/**
 * Video showcase — host your own videos permanently on Cloudflare R2, with a
 * static gallery page, no YouTube required.
 *
 * Videos are declared in the model's `videos` global argument (file, title,
 * description, date, optional poster). Three methods:
 *
 * - `plan`    — read-only. Hash every local file, list the bucket, render the
 *               gallery (`index.html`) and feed (`videos.json`), and record
 *               which objects need uploading.
 * - `publish` — upload new or changed objects through Cloudflare's `cf` CLI
 *               (`cf r2 objects put --body @file`). A dry-run unless the model
 *               sets `allowWrites` **and** the call passes `apply: true`. Every
 *               upload's ETag is checked against the file's MD5. Videos and
 *               posters go first and the pages last, so the gallery never
 *               links a missing file.
 * - `verify`  — read-only HTTP checks against `publicUrl`: status, size,
 *               Content-Type, and a `206` answer to a Range request so
 *               players can seek.
 *
 * Constraints, measured against `cf` 1.0 on 2026-11-30:
 *
 * - The R2 REST upload cf uses caps each object at **300 MB**. Larger files
 *   are refused by `plan` before anything is sent.
 * - That upload stores every object as `application/octet-stream`; it has no
 *   Content-Type option. Serve the bucket through a custom domain and set
 *   Content-Type with a zone Response Header Transform Rule (see README).
 *   `verify` fails until that is in place.
 * - Replaced files stay cached at the edge for their TTL (4 h measured on an
 *   R2 custom domain). Set `zone` and publish purges every URL it
 *   overwrote, plus `/` when the gallery changes.
 * - Nothing is ever deleted. Objects in the bucket that the manifest no longer
 *   names are reported as `orphans`, so a published link never breaks by
 *   accident.
 *
 * Authentication is cf's own: its OAuth profile (`cf auth login`) or
 * `apiToken`, passed as CLOUDFLARE_API_TOKEN in the child environment.
 *
 * @module
 */
// extensions/models/video_showcase.ts
import { z } from "npm:zod@4";
import { createHash } from "node:crypto";

/** Largest object the R2 REST upload endpoint accepts. */
export const MAX_OBJECT_BYTES = 300 * 1024 * 1024;

const VideoSchema = z.object({
  file: z.string().min(1).describe(
    "Path to the video file (MP4 or WebM). Absolute, ~-relative, or relative to the directory swamp runs in.",
  ),
  title: z.string().min(1).describe("Title shown on the gallery card."),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional().describe(
    "Stable URL name (videos/<slug>.<ext>, #<slug>). Derived from the title when omitted — set it explicitly to keep links stable if you retitle.",
  ),
  description: z.string().default("").describe("Paragraph under the title."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(
    "Publication date, YYYY-MM-DD. The gallery lists newest first.",
  ),
  poster: z.string().optional().describe(
    "Optional poster image (JPEG, PNG or WebP) shown before playback.",
  ),
  links: z.array(z.object({
    label: z.string().min(1),
    url: z.string().url(),
  })).default([]).describe(
    'Extra links on the card, e.g. [{label: "YouTube", url: "…"}].',
  ),
});

export type Video = z.infer<typeof VideoSchema>;

const GlobalArgsSchema = z.object({
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/).describe(
    "R2 bucket that holds the showcase.",
  ),
  publicUrl: z.string().url().describe(
    "Public origin of the bucket, e.g. https://videos.example.com (its R2 custom domain). Used by verify and for absolute links in videos.json.",
  ),
  siteTitle: z.string().default("Videos").describe("Gallery page title."),
  siteDescription: z.string().default("").describe(
    "Intro paragraph at the top of the gallery.",
  ),
  videos: z.array(VideoSchema).default([]).describe(
    "The videos to publish.",
  ),
  apiToken: z.string().min(1).meta({ sensitive: true }).optional().describe(
    "Cloudflare API token with R2 write, passed to cf as CLOUDFLARE_API_TOKEN. Store in a vault. When omitted, cf uses its OAuth profile (`cf auth login`).",
  ),
  accountId: z.string().optional().describe(
    "Cloudflare account ID, passed as CLOUDFLARE_ACCOUNT_ID. Needed when the credential cannot list accounts.",
  ),
  profile: z.string().optional().describe("Named cf OAuth profile."),
  cfCommand: z.array(z.string().min(1)).min(1).default(["cf"]).describe(
    'Command that launches cf, e.g. ["cf"] or ["npx", "-y", "cf"].',
  ),
  allowWrites: z.boolean().default(false).describe(
    "Permit publish to upload when the call also passes apply=true. Off by default.",
  ),
  timeoutMs: z.number().int().positive().default(15 * 60_000).describe(
    "Kill a single cf invocation (one upload) that runs longer than this.",
  ),
  workDir: z.string().optional().describe(
    "Directory cf runs in and rendered pages are staged in. cf writes an account cache into its working directory, so this must not be a git repo. Default: $XDG_CACHE_HOME/swamp-video-showcase, else ~/.cache/swamp-video-showcase.",
  ),
  zone: z.string().regex(
    /^([0-9a-f]{32}|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+)$/i,
    "zone must be a domain name (example.com) or a 32-character zone ID",
  ).optional().describe(
    "Your domain on Cloudflare (e.g. example.com), or its zone ID. setup needs it to attach publicUrl's host and add the serving rules; publish uses it to purge every object it replaces (and / when index.html changes) from the edge cache. Without it, a replaced file can stay cached for its full TTL (4 h measured on an R2 custom domain).",
  ),
});

export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const ItemSchema = z.object({
  key: z.string(),
  kind: z.enum(["video", "poster", "page"]),
  source: z.string().describe("Local path, or 'rendered' for pages."),
  bytes: z.number().int(),
  md5: z.string(),
  contentType: z.string(),
  remoteEtag: z.string().nullable(),
  action: z.enum(["upload", "unchanged"]),
});

export type Item = z.infer<typeof ItemSchema>;

const PlanSchema = z.object({
  bucket: z.string(),
  publicUrl: z.string(),
  items: z.array(ItemSchema),
  uploads: z.number().int(),
  uploadBytes: z.number().int(),
  orphans: z.array(z.string()),
  plannedAt: z.string(),
});

const PublishSchema = z.object({
  bucket: z.string(),
  mode: z.enum(["dry-run", "apply"]),
  uploaded: z.array(z.object({
    key: z.string(),
    bytes: z.number().int(),
    etag: z.string(),
  })),
  skipped: z.array(z.string()),
  pending: z.array(z.string()).describe("Keys a dry-run would upload."),
  purged: z.array(z.string()).describe(
    "URLs purged from the edge cache after upload (empty without zone).",
  ),
  stale: z.array(z.string()).describe(
    "Replaced URLs left cached because zone is not set.",
  ),
  orphans: z.array(z.string()),
  publishedAt: z.string(),
});

const CheckSchema = z.object({
  url: z.string(),
  ok: z.boolean(),
  status: z.number().int().nullable(),
  contentType: z.string().nullable(),
  expected: z.string(),
  problem: z.string().nullable(),
});

const VerificationSchema = z.object({
  publicUrl: z.string(),
  passed: z.boolean(),
  checks: z.array(CheckSchema),
  verifiedAt: z.string(),
});

const PlanArgsSchema = z.object({});
const PublishArgsSchema = z.object({
  apply: z.boolean().default(false).describe(
    "Upload for real. Also requires the model's allowWrites; otherwise publish is a dry-run.",
  ),
});
const VerifyArgsSchema = z.object({
  timeoutMs: z.number().int().positive().default(30_000).describe(
    "Per-request timeout.",
  ),
});

type Logger = {
  info: (message: string, props?: Record<string, unknown>) => void;
  warn: (message: string, props?: Record<string, unknown>) => void;
};

type MethodContext = {
  globalArgs: GlobalArgs;
  logger: Logger;
  writeResource: (
    specName: string,
    instanceName: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
};

// ---------------------------------------------------------------- helpers

const CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  html: "text/html",
  json: "application/json",
};

/** Lower-case extension of a path or key, without the dot. */
export function extensionOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : "";
}

/** The Content-Type a key should be served with. */
export function contentTypeFor(key: string): string {
  return CONTENT_TYPES[extensionOf(key)] ?? "application/octet-stream";
}

/** URL-safe slug from a title: "Deploy … streamdeck!" → "deploy-…-streamdeck". */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  if (!slug) {
    throw new Error(`title "${title}" yields an empty slug — set slug`);
  }
  return slug;
}

/** Expand ~ and resolve a manifest path against the current directory. */
export function resolvePath(path: string): string {
  if (path === "~" || path.startsWith("~/")) {
    const home = Deno.env.get("HOME");
    if (!home) throw new Error(`cannot expand ${path}: HOME is not set`);
    return home + path.slice(1);
  }
  return path.startsWith("/") ? path : `${Deno.cwd()}/${path}`;
}

/** Escape text for HTML element content and attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Hex MD5 of a file, streamed so large videos are not held in memory. */
export async function md5File(path: string): Promise<string> {
  const hash = createHash("md5");
  const file = await Deno.open(path, { read: true });
  try {
    for await (const chunk of file.readable) hash.update(chunk);
  } catch (e) {
    // readable closes the file itself on completion; only close on error
    try {
      file.close();
    } catch { /* already closed */ }
    throw e;
  }
  return hash.digest("hex");
}

/** Hex MD5 of in-memory bytes. */
export function md5Bytes(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

/** A video with its derived slug and object keys. */
export type ResolvedVideo = Video & {
  slug: string;
  path: string;
  key: string;
  posterPath: string | null;
  posterKey: string | null;
};

/** Derive slugs and keys, refusing duplicates and unsupported formats. */
export function resolveVideos(videos: Video[]): ResolvedVideo[] {
  const seen = new Set<string>();
  return videos.map((v) => {
    const slug = v.slug ?? slugify(v.title);
    if (seen.has(slug)) {
      throw new Error(`two videos share the slug "${slug}" — set slug on one`);
    }
    seen.add(slug);
    const ext = extensionOf(v.file);
    if (!["mp4", "m4v", "webm"].includes(ext)) {
      throw new Error(`${v.file}: only .mp4, .m4v and .webm are supported`);
    }
    const pExt = v.poster ? extensionOf(v.poster) : null;
    if (pExt && !["jpg", "jpeg", "png", "webp"].includes(pExt)) {
      throw new Error(`${v.poster}: poster must be .jpg, .png or .webp`);
    }
    return {
      ...v,
      slug,
      path: resolvePath(v.file),
      key: `videos/${slug}.${ext === "m4v" ? "mp4" : ext}`,
      posterPath: v.poster ? resolvePath(v.poster) : null,
      posterKey: v.poster
        ? `posters/${slug}.${pExt === "jpg" ? "jpeg" : pExt}`
        : null,
    };
  });
}

/** Newest first; undated videos last, in manifest order. */
function byDateDesc(a: ResolvedVideo, b: ResolvedVideo): number {
  if (a.date && b.date) return b.date.localeCompare(a.date);
  if (a.date) return -1;
  if (b.date) return 1;
  return 0;
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

/** Render the gallery page. Links are relative so the page works on any origin. */
export function renderIndex(
  globalArgs: Pick<GlobalArgs, "siteTitle" | "siteDescription">,
  videos: ResolvedVideo[],
  sizes: Map<string, number>,
): string {
  const cards = [...videos].sort(byDateDesc).map((v) => {
    const poster = v.posterKey ? ` poster="${escapeHtml(v.posterKey)}"` : "";
    const type = contentTypeFor(v.key);
    const size = sizes.get(v.key);
    const links = [
      `<a href="${escapeHtml(v.key)}" download>Download${
        size ? ` (${formatBytes(size)})` : ""
      }</a>`,
      `<a href="#${escapeHtml(v.slug)}">Link</a>`,
      ...v.links.map((l) =>
        `<a href="${escapeHtml(l.url)}" rel="noopener">${
          escapeHtml(l.label)
        }</a>`
      ),
    ].join("\n          ");
    return `    <article id="${escapeHtml(v.slug)}">
      <video controls preload="metadata" playsinline${poster}>
        <source src="${escapeHtml(v.key)}" type="${type}">
        <a href="${escapeHtml(v.key)}">Download the video</a>
      </video>
      <div class="meta">
        <h2><a href="#${escapeHtml(v.slug)}">${escapeHtml(v.title)}</a></h2>
        ${v.date ? `<time datetime="${v.date}">${v.date}</time>` : ""}
        ${
      v.description
        ? `<p>${escapeHtml(v.description).replaceAll("\n", "<br>")}</p>`
        : ""
    }
        <nav>
          ${links}
        </nav>
      </div>
    </article>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(globalArgs.siteTitle)}</title>
  <meta name="description" content="${escapeHtml(globalArgs.siteDescription)}">
  <link rel="alternate" type="application/json" href="videos.json">
  <style>
    :root { color-scheme: light dark; --bg: #f6f7f4; --fg: #1c1f1a; --muted: #5d6457; --card: #ffffff; --line: #dfe3da; --accent: #2f6b3a; }
    @media (prefers-color-scheme: dark) { :root { --bg: #121411; --fg: #e6e9e2; --muted: #9aa292; --card: #1b1e19; --line: #2c3129; --accent: #8fcf8c; } }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
    header, main, footer { max-width: 1100px; margin: 0 auto; padding: 0 16px; }
    header { padding-top: 48px; padding-bottom: 24px; }
    h1 { margin: 0 0 8px; font-size: clamp(1.8rem, 4vw, 2.6rem); letter-spacing: -0.02em; }
    header p { margin: 0; color: var(--muted); max-width: 65ch; }
    main { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 460px), 1fr)); gap: 24px; padding-bottom: 48px; }
    article { background: var(--card); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; scroll-margin-top: 16px; }
    article:target { outline: 2px solid var(--accent); }
    video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #000; }
    .meta { padding: 16px 18px 18px; }
    h2 { margin: 0; font-size: 1.15rem; line-height: 1.3; }
    h2 a { color: inherit; text-decoration: none; }
    time { display: block; margin-top: 4px; color: var(--muted); font-size: 0.875rem; }
    .meta p { margin: 10px 0 0; }
    nav { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 12px; font-size: 0.9rem; }
    nav a { color: var(--accent); }
    footer { padding-bottom: 32px; color: var(--muted); font-size: 0.8rem; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(globalArgs.siteTitle)}</h1>
    ${
    globalArgs.siteDescription
      ? `<p>${escapeHtml(globalArgs.siteDescription)}</p>`
      : ""
  }
  </header>
  <main>
${cards}
  </main>
  <footer>${videos.length} video${
    videos.length === 1 ? "" : "s"
  } · published with swamp · <a href="videos.json">videos.json</a></footer>
</body>
</html>
`;
}

/** Machine-readable feed of the showcase, with absolute URLs. */
export function renderFeed(
  globalArgs: Pick<GlobalArgs, "siteTitle" | "publicUrl">,
  videos: ResolvedVideo[],
  sizes: Map<string, number>,
): string {
  const base = globalArgs.publicUrl.replace(/\/+$/, "");
  return JSON.stringify(
    {
      title: globalArgs.siteTitle,
      url: `${base}/`,
      videos: [...videos].sort(byDateDesc).map((v) => ({
        slug: v.slug,
        title: v.title,
        description: v.description,
        date: v.date ?? null,
        url: `${base}/${v.key}`,
        page: `${base}/#${v.slug}`,
        poster: v.posterKey ? `${base}/${v.posterKey}` : null,
        contentType: contentTypeFor(v.key),
        bytes: sizes.get(v.key) ?? null,
        links: v.links,
      })),
    },
    null,
    2,
  ) + "\n";
}

// --------------------------------------------------------------------- cf

/** Environment for every cf child: quiet, no telemetry, and the credential. */
export function cfEnv(globalArgs: GlobalArgs): Record<string, string> {
  const env: Record<string, string> = {
    CF_QUIET: "1",
    NO_COLOR: "1",
    CF_NO_OSC_PROGRESS: "1",
    CF_SEND_TELEMETRY: "false",
  };
  if (globalArgs.apiToken) env.CLOUDFLARE_API_TOKEN = globalArgs.apiToken;
  if (globalArgs.accountId) env.CLOUDFLARE_ACCOUNT_ID = globalArgs.accountId;
  return env;
}

/**
 * URLs the edge may hold stale copies of after these uploads: every object
 * that existed before (remoteEtag set), plus `/` whenever index.html changed,
 * because the root is served from index.html by a rewrite and cached apart.
 */
export function replacedUrls(publicUrl: string, uploaded: Item[]): string[] {
  const base = publicUrl.replace(/\/+$/, "");
  const urls = uploaded
    .filter((i) => i.remoteEtag !== null)
    .map((i) => `${base}/${i.key}`);
  if (uploaded.some((i) => i.key === "index.html")) urls.push(`${base}/`);
  return [...new Set(urls)];
}

/** Purge URLs from the zone's edge cache, 30 per request (the Free-plan cap). */
export async function purgeUrls(
  globalArgs: GlobalArgs,
  urls: string[],
): Promise<void> {
  const zoneId = await resolveZoneId(globalArgs);
  for (let i = 0; i < urls.length; i += 30) {
    // --force: cf asks "Continue?" before a purge and, without a TTY, exits 0
    // having done nothing (measured 2026-11-30).
    await cfJson(globalArgs, [
      "cache",
      "purge",
      "--zone",
      zoneId,
      "--force",
      "--body",
      JSON.stringify({ files: urls.slice(i, i + 30) }),
    ]);
  }
}

/**
 * cf writes `.cloudflare/cache/cloudflare-account.json` (account ID and a
 * name that can hold the owner's email) into its working directory, so it
 * runs in a private cache directory, never the swamp repo.
 */
export function workDir(globalArgs: GlobalArgs): string {
  if (globalArgs.workDir) return globalArgs.workDir;
  const xdg = Deno.env.get("XDG_CACHE_HOME");
  const base = xdg ?? `${Deno.env.get("HOME") ?? "/tmp"}/.cache`;
  return `${base}/swamp-video-showcase`;
}

/** Keep the informative tail of cf's stderr (its last error box). */
export function summarise(text: string, token?: string): string {
  const lines = text.split("\n");
  const box = lines.findLastIndex((l) => l.startsWith("┌"));
  const cleaned = (box >= 0 ? lines.slice(box) : lines)
    .map((l) => l.replace(/^[│┌└]\s?/, "").trim())
    .filter((l) => l.length > 0)
    .join(" · ")
    .slice(0, 600);
  return token ? cleaned.split(token).join("[redacted]") : cleaned;
}

/** One cf invocation's exit code and output. */
export type CfOutput = { code: number; stdout: string; stderr: string };

/** Create a private directory if needed and return its path. */
async function ensureDir(path: string): Promise<string> {
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  return path;
}

/**
 * Retry policy for Cloudflare rate limits. Only HTTP 429 is retried: the API
 * rejected the request without acting on it, so a retry cannot duplicate a
 * write. Other failures (including 5xx, where a write may have happened) are
 * returned to the caller. Exported so tests can shorten the delay.
 */
export const RETRY = { attempts: 4, baseMs: 2000 };

const RATE_LIMITED = /\b429\b|too many requests|rate.?limit/i;

/** Run cf, retrying rate-limited calls with exponential backoff. */
export async function cfRun(
  globalArgs: GlobalArgs,
  argv: string[],
): Promise<CfOutput> {
  for (let attempt = 1;; attempt++) {
    const out = await cfOnce(globalArgs, argv);
    if (
      out.code === 0 || attempt >= RETRY.attempts ||
      !RATE_LIMITED.test(out.stderr + out.stdout)
    ) return out;
    await new Promise((r) => setTimeout(r, RETRY.baseMs * 2 ** (attempt - 1)));
  }
}

/** Run cf once; never throws on a non-zero exit (callers decide what a failure means). */
async function cfOnce(
  globalArgs: GlobalArgs,
  argv: string[],
): Promise<CfOutput> {
  const [bin, ...prefix] = globalArgs.cfCommand;
  const full = [
    ...prefix,
    ...(globalArgs.profile ? ["--profile", globalArgs.profile] : []),
    ...argv,
  ];
  const cwd = workDir(globalArgs);
  await Deno.mkdir(cwd, { recursive: true, mode: 0o700 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), globalArgs.timeoutMs);
  let out: Deno.CommandOutput;
  try {
    out = await new Deno.Command(bin, {
      args: full,
      cwd,
      env: cfEnv(globalArgs),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: controller.signal,
    }).output();
  } catch (cause) {
    if (controller.signal.aborted) {
      throw new Error(
        `cf ${
          argv.slice(0, 3).join(" ")
        } timed out after ${globalArgs.timeoutMs}ms`,
      );
    }
    if (cause instanceof Deno.errors.NotFound) {
      throw new Error(
        `"${bin}" was not found on PATH — install cf with \`npm i -g cf\` or set cfCommand`,
      );
    }
    throw cause;
  } finally {
    clearTimeout(timer);
  }
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr),
  };
}

/** Run cf and parse JSON stdout; throws on a non-zero exit or non-JSON. */
export async function cfJson(
  globalArgs: GlobalArgs,
  argv: string[],
): Promise<unknown> {
  const { code, stdout, stderr } = await cfRun(globalArgs, argv);
  if (code !== 0) {
    throw new Error(
      `cf ${argv.slice(0, 3).join(" ")} exited ${code}: ${
        summarise(stderr || stdout, globalArgs.apiToken)
      }`,
    );
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(
      `cf ${argv.slice(0, 3).join(" ")} did not return JSON: ${
        summarise(stdout, globalArgs.apiToken)
      }`,
    );
  }
}

const RemoteObjectSchema = z.object({
  key: z.string(),
  etag: z.string(),
  size: z.coerce.number(),
}).passthrough();

/** Every object in the bucket, keyed by name. */
export async function listRemote(
  globalArgs: GlobalArgs,
): Promise<Map<string, z.infer<typeof RemoteObjectSchema>>> {
  // cf returns one page as a bare array and drops the cursor (measured
  // 2026-11-30: --per-page 2 on a 5-object bucket returned 2 and no cursor),
  // so page with --start-after <last key> until a short page comes back.
  const all = new Map<string, z.infer<typeof RemoteObjectSchema>>();
  let after: string | undefined;
  for (;;) {
    const raw = await cfJson(globalArgs, [
      "r2",
      "objects",
      "list",
      "--bucket-name",
      globalArgs.bucket,
      "--per-page",
      String(LIST_PAGE),
      ...(after ? ["--start-after", after] : []),
    ]);
    const list = Array.isArray(raw)
      ? raw
      : ((raw as { objects?: unknown[] })?.objects ?? []);
    const page = z.array(RemoteObjectSchema).parse(list);
    for (const o of page) all.set(o.key, o);
    if (page.length < LIST_PAGE) return all;
    const last = page[page.length - 1].key;
    if (last === after) return all; // defensive: never loop on a repeated page
    after = last;
  }
}

/** Objects per list request (R2's maximum). */
export const LIST_PAGE = 1000;

/** Strip the quotes some APIs wrap an ETag in. */
export function normaliseEtag(etag: string): string {
  return etag.replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
}

// ------------------------------------------------------------------ plan

type Built = {
  items: Item[];
  orphans: string[];
  pages: Map<string, Uint8Array>;
};

/** Hash local files, render pages, and diff against the bucket. */
export async function buildPlan(globalArgs: GlobalArgs): Promise<Built> {
  if (globalArgs.videos.length === 0) {
    throw new Error("no videos configured — add entries to the videos list");
  }
  const videos = resolveVideos(globalArgs.videos);
  const remote = await listRemote(globalArgs);

  const local: Omit<Item, "remoteEtag" | "action">[] = [];
  const sizes = new Map<string, number>();
  const addFile = async (path: string, key: string, kind: Item["kind"]) => {
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(path);
    } catch {
      throw new Error(`${path} (for ${key}) does not exist or is unreadable`);
    }
    if (!stat.isFile) throw new Error(`${path} is not a regular file`);
    if (stat.size > MAX_OBJECT_BYTES) {
      throw new Error(
        `${path} is ${
          formatBytes(stat.size)
        }; the R2 upload cf uses accepts at most 300 MB per object — re-encode or split it`,
      );
    }
    if (stat.size === 0) throw new Error(`${path} is empty`);
    sizes.set(key, stat.size);
    local.push({
      key,
      kind,
      source: path,
      bytes: stat.size,
      md5: await md5File(path),
      contentType: contentTypeFor(key),
    });
  };
  for (const v of videos) {
    await addFile(v.path, v.key, "video");
    if (v.posterPath && v.posterKey) {
      await addFile(v.posterPath, v.posterKey, "poster");
    }
  }

  const enc = new TextEncoder();
  const pages = new Map<string, Uint8Array>([
    ["index.html", enc.encode(renderIndex(globalArgs, videos, sizes))],
    ["videos.json", enc.encode(renderFeed(globalArgs, videos, sizes))],
  ]);
  for (const [key, bytes] of pages) {
    local.push({
      key,
      kind: "page",
      source: "rendered",
      bytes: bytes.length,
      md5: md5Bytes(bytes),
      contentType: contentTypeFor(key),
    });
  }

  const items: Item[] = local.map((l) => {
    const r = remote.get(l.key);
    const remoteEtag = r ? normaliseEtag(r.etag) : null;
    return {
      ...l,
      remoteEtag,
      action: remoteEtag === l.md5 ? "unchanged" : "upload",
    };
  });
  const wanted = new Set(items.map((i) => i.key));
  const orphans = [...remote.keys()].filter((k) => !wanted.has(k)).sort();
  return { items, orphans, pages };
}

/** Upload order: media first, pages last, so the page never links a gap. */
export function uploadOrder(items: Item[]): Item[] {
  const rank = { video: 0, poster: 1, page: 2 } as const;
  return items
    .filter((i) => i.action === "upload")
    .sort((a, b) =>
      rank[a.kind] - rank[b.kind] ||
      (a.key === "index.html" ? 1 : 0) - (b.key === "index.html" ? 1 : 0)
    );
}

// ---------------------------------------------------------------- verify

/** Check one URL; never throws. */
export async function checkUrl(
  url: string,
  expected: { contentType: string; bytes?: number; range?: boolean },
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<z.infer<typeof CheckSchema>> {
  const fail = (
    status: number | null,
    contentType: string | null,
    problem: string,
  ) => ({
    url,
    ok: false,
    status,
    contentType,
    expected: expected.contentType,
    problem,
  });
  try {
    const headers: Record<string, string> = expected.range
      ? { Range: "bytes=0-1" }
      : {};
    const res = await fetchImpl(url, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Read only what we need; a full video body is never downloaded.
    await res.body?.cancel();
    const ct = res.headers.get("content-type");
    const base = ct?.split(";")[0].trim().toLowerCase() ?? null;
    if (expected.range) {
      if (res.status !== 206) {
        return fail(
          res.status,
          ct,
          `Range request answered ${res.status}, not 206 — players cannot seek`,
        );
      }
      const total = res.headers.get("content-range")?.split("/")[1];
      if (expected.bytes && total && Number(total) !== expected.bytes) {
        return fail(
          res.status,
          ct,
          `size ${total} != local ${expected.bytes} bytes`,
        );
      }
    } else if (res.status !== 200) {
      return fail(res.status, ct, `HTTP ${res.status}`);
    }
    if (base !== expected.contentType) {
      return fail(
        res.status,
        ct,
        `Content-Type ${
          ct ?? "(none)"
        }; expected ${expected.contentType} — add the Content-Type transform rule (README)`,
      );
    }
    return {
      url,
      ok: true,
      status: res.status,
      contentType: ct,
      expected: expected.contentType,
      problem: null,
    };
  } catch (e) {
    return fail(null, null, e instanceof Error ? e.message : String(e));
  }
}

// ------------------------------------------------------------------ setup

/** Cloudflare responses setup and publish rely on, validated before use. */
const ZoneSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().min(1),
});
const BucketListSchema = z.object({
  buckets: z.array(z.object({ name: z.string() })).default([]),
});
const DomainListSchema = z.object({
  domains: z.array(z.object({
    domain: z.string(),
    status: z.object({
      ownership: z.string().optional(),
      ssl: z.string().optional(),
    }).partial().optional(),
  })).default([]),
});
const RulesetSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/),
  rules: z.array(z.object({
    description: z.string().optional(),
    expression: z.string().optional(),
    action: z.string().optional(),
    action_parameters: z.record(z.string(), z.unknown()).optional(),
  })).default([]),
});
const PutObjectSchema = z.object({ etag: z.string() });

/** Validate a cf response, naming the command when its shape is unexpected. */
export function parseResponse<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  what: string,
): T {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new Error(
      `unexpected response from cf ${what}: ${
        r.error.issues.map((i) =>
          `${i.path.join(".") || "(root)"}: ${i.message}`
        ).join("; ")
      }`,
    );
  }
  return r.data;
}

const ZONE_ID = /^[0-9a-f]{32}$/;

/** Zone ID for `zone`, which may already be an ID or a domain name. */
export async function resolveZoneId(globalArgs: GlobalArgs): Promise<string> {
  return (await resolveZone(globalArgs)).id;
}

/** The zone's ID and name. A bare ID is looked up so its name is known too. */
export async function resolveZone(
  globalArgs: GlobalArgs,
): Promise<{ id: string; name: string }> {
  const zone = globalArgs.zone;
  if (!zone) {
    throw new Error(
      "zone is not set — set it to your domain on Cloudflare, e.g. example.com",
    );
  }
  const argv = ZONE_ID.test(zone)
    ? ["zones", "get", "--zone", zone]
    : ["zones", "list", "--name", zone];
  const raw = await cfJson(globalArgs, argv);
  const found = Array.isArray(raw) ? raw[0] : raw;
  if (found === undefined) {
    throw new Error(
      `zone "${zone}" was not found in your Cloudflare account — check the spelling, or that you are logged in to the right account`,
    );
  }
  return parseResponse(ZoneSchema, found, argv.slice(0, 2).join(" "));
}

/** One rule in a Cloudflare zone ruleset, as setup writes it. */
export type ZoneRule = {
  description: string;
  expression: string;
  action: "rewrite";
  action_parameters: Record<string, unknown>;
};

/** Path extension, as Cloudflare's rules language sees it (lower-case, no dot). */
const EXT = "http.request.uri.path.extension";

/**
 * The zone rules that make an R2 custom domain serve the showcase. R2's REST
 * upload stores every object as application/octet-stream, so four response
 * header rules set Content-Type, and one rewrite makes `/` serve index.html.
 *
 * Five rules, because Cloudflare's Free plan allows 10 Transform Rules per
 * zone in total. Videos and images each take one rule: the value is built
 * from the extension (`concat("video/", ext)`), which is why stored keys use
 * the extension that names the type (.mp4, .webm, .jpeg, .png, .webp).
 * The response rules see the path after the rewrite, so `/` matches "html".
 * Every rule is scoped to `host` and named after it, so nothing else on the
 * zone is touched and two showcases can share a zone.
 */
export function showcaseRules(
  host: string,
): { headers: ZoneRule[]; root: ZoneRule[] } {
  const h = `http.host eq "${host}"`;
  const header = (
    name: string,
    cond: string,
    value: { value: string } | { expression: string },
  ): ZoneRule => ({
    description: `video-showcase ${host}: Content-Type for ${name}`,
    expression: `${h} and ${cond}`,
    action: "rewrite",
    action_parameters: {
      headers: { "Content-Type": { operation: "set", ...value } },
    },
  });
  const headers = [
    header("pages", `(http.request.uri.path eq "/" or ${EXT} eq "html")`, {
      value: "text/html; charset=utf-8",
    }),
    header("the feed", `${EXT} eq "json"`, {
      value: "application/json; charset=utf-8",
    }),
    header("videos", `${EXT} in {"mp4" "webm"}`, {
      expression: `concat("video/", ${EXT})`,
    }),
    header("posters", `${EXT} in {"jpeg" "png" "webp"}`, {
      expression: `concat("image/", ${EXT})`,
    }),
  ];
  const root: ZoneRule[] = [{
    description: `video-showcase ${host}: / serves index.html`,
    expression: `${h} and http.request.uri.path eq "/"`,
    action: "rewrite",
    action_parameters: { uri: { path: { value: "/index.html" } } },
  }];
  return { headers, root };
}

/** JSON with sorted keys, so two rules compare equal regardless of key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${
      Object.keys(v as Record<string, unknown>).sort().map((k) =>
        `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`
      ).join(",")
    }}`;
  }
  return JSON.stringify(v);
}

/** True when an existing rule does what `want` does. */
export function sameRule(have: Partial<ZoneRule>, want: ZoneRule): boolean {
  return have.expression === want.expression && have.action === want.action &&
    canonical(have.action_parameters) === canonical(want.action_parameters);
}

const SetupStepSchema = z.object({
  step: z.string(),
  status: z.enum(["ok", "create", "add", "blocked"]),
  detail: z.string(),
});

export type SetupStep = z.infer<typeof SetupStepSchema>;

const SetupSchema = z.object({
  mode: z.enum(["dry-run", "apply"]),
  bucket: z.string(),
  host: z.string(),
  zone: z.string(),
  steps: z.array(SetupStepSchema),
  setupAt: z.string(),
});

const SetupArgsSchema = z.object({
  apply: z.boolean().default(false).describe(
    "Make the changes. Also requires the model's allowWrites; otherwise setup only reports what it would do.",
  ),
});

/** A write setup will make once the whole plan is known to be safe. */
type SetupWrite = { label: string; argv: string[] };

/** The phases setup manages, with the rules each needs. */
function phases(host: string): [string, ZoneRule[]][] {
  const r = showcaseRules(host);
  return [
    ["http_response_headers_transform", r.headers],
    ["http_request_transform", r.root],
  ];
}

/**
 * Read the account and decide what setup must do. Never writes. Rules are
 * only ever added: an existing ruleset gets the missing showcase rules one at
 * a time, so other rules on the zone survive; a showcase rule that exists
 * but differs is `blocked` rather than overwritten.
 */
export async function planSetup(
  globalArgs: GlobalArgs,
): Promise<{
  steps: SetupStep[];
  writes: SetupWrite[];
  host: string;
  zoneName: string;
}> {
  const url = new URL(globalArgs.publicUrl);
  if (url.protocol !== "https:" || (url.pathname !== "/" && url.pathname)) {
    throw new Error(
      `publicUrl must be https://<host> with no path (got ${globalArgs.publicUrl})`,
    );
  }
  const host = url.hostname;
  const zone = await resolveZone(globalArgs);
  if (host === zone.name || !host.endsWith(`.${zone.name}`)) {
    throw new Error(
      `${host} must be a subdomain of your zone ${zone.name} (e.g. videos.${zone.name})`,
    );
  }
  const bucket = globalArgs.bucket;
  const steps: SetupStep[] = [];
  const writes: SetupWrite[] = [];

  // 1. Bucket
  // Filter by name so pagination can never hide the bucket.
  const list = await cfJson(globalArgs, [
    "r2",
    "buckets",
    "list",
    "--name-contains",
    bucket,
  ]);
  const hasBucket = parseResponse(BucketListSchema, list, "r2 buckets list")
    .buckets.some((b) => b.name === bucket);
  if (hasBucket) {
    steps.push({ step: "bucket", status: "ok", detail: `${bucket} exists` });
  } else {
    steps.push({
      step: "bucket",
      status: "create",
      detail: `create ${bucket}`,
    });
    writes.push({
      label: `create bucket ${bucket}`,
      argv: ["r2", "buckets", "create", "--name", bucket],
    });
  }

  // 2. Custom domain
  let attached: z.infer<typeof DomainListSchema>["domains"][number] | undefined;
  if (hasBucket) {
    const d = await cfJson(globalArgs, [
      "r2",
      "buckets",
      "domains",
      "custom",
      "list",
      "--bucket-name",
      bucket,
    ]);
    attached = parseResponse(
      DomainListSchema,
      d,
      "r2 buckets domains custom list",
    )
      .domains.find((x) => x.domain === host);
  }
  if (attached) {
    const st = attached.status ?? {};
    steps.push({
      step: "domain",
      status: "ok",
      detail: `${host} attached (ownership ${st.ownership ?? "?"}, ssl ${
        st.ssl ?? "?"
      })`,
    });
  } else {
    steps.push({
      step: "domain",
      status: "create",
      detail: `attach ${host} to ${bucket}`,
    });
    writes.push({
      label: `attach ${host}`,
      argv: [
        "r2",
        "buckets",
        "domains",
        "custom",
        "create",
        bucket,
        "--body",
        JSON.stringify({
          domain: host,
          enabled: true,
          zoneId: zone.id,
          minTLS: "1.2",
        }),
      ],
    });
  }

  // 3. Rules, per phase
  for (const [phase, wanted] of phases(host)) {
    const got = await cfRun(globalArgs, [
      "rulesets",
      "entrypoint",
      "get",
      phase,
      "--zone",
      zone.id,
    ]);
    const missingPhase = got.code !== 0 &&
      /10003|could not find entrypoint/i.test(got.stderr + got.stdout);
    if (got.code !== 0 && !missingPhase) {
      throw new Error(
        `reading ${phase} rules failed: ${
          summarise(got.stderr || got.stdout, globalArgs.apiToken)
        }`,
      );
    }
    if (missingPhase) {
      steps.push({
        step: `rules ${phase}`,
        status: "create",
        detail:
          `no rules of this kind yet — create them with ${wanted.length} showcase rule(s)`,
      });
      writes.push({
        label: `create ${phase} rules`,
        argv: [
          "rulesets",
          "entrypoint",
          "update",
          phase,
          "--zone",
          zone.id,
          "--body",
          JSON.stringify({ rules: wanted }),
        ],
      });
      continue;
    }
    let json: unknown;
    try {
      json = JSON.parse(got.stdout);
    } catch {
      throw new Error(
        `cf rulesets entrypoint get ${phase} did not return JSON`,
      );
    }
    const ruleset = parseResponse(
      RulesetSchema,
      json,
      `rulesets entrypoint get ${phase}`,
    );
    const existing = ruleset.rules as Partial<ZoneRule>[];
    for (const want of wanted) {
      const have = existing.find((r) => r.description === want.description);
      if (have && sameRule(have, want)) {
        steps.push({
          step: `rule ${want.description}`,
          status: "ok",
          detail: "present",
        });
      } else if (have) {
        steps.push({
          step: `rule ${want.description}`,
          status: "blocked",
          detail:
            "a rule with this name exists but does something different — fix or delete it in the dashboard (Rules → Transform Rules), then run setup again",
        });
      } else {
        steps.push({
          step: `rule ${want.description}`,
          status: "add",
          detail:
            `add to the existing ${phase} rules (${existing.length} kept)`,
        });
        writes.push({
          label: `add rule ${want.description}`,
          argv: [
            "rulesets",
            "rules",
            "create",
            ruleset.id,
            "--zone",
            zone.id,
            "--body",
            JSON.stringify(want),
          ],
        });
      }
    }
  }
  return { steps, writes, host, zoneName: zone.name };
}

// ------------------------------------------------------------------ checks

/** What a pre-flight check returns. */
export type CheckResult = { pass: boolean; errors?: string[] };

type CheckContext = { globalArgs: GlobalArgs; methodName?: string };

/** Problems with publicUrl and zone, found without calling Cloudflare. */
export function configProblems(
  globalArgs: GlobalArgs,
  needsZone: boolean,
): string[] {
  const errors: string[] = [];
  let host = "";
  try {
    const url = new URL(globalArgs.publicUrl);
    host = url.hostname;
    if (url.protocol !== "https:") {
      errors.push("publicUrl must start with https://");
    }
    if (url.pathname !== "/" && url.pathname !== "") {
      errors.push(`publicUrl must have no path (got ${url.pathname})`);
    }
  } catch {
    errors.push(`publicUrl is not a URL: ${globalArgs.publicUrl}`);
  }
  if (needsZone && !globalArgs.zone) {
    errors.push(
      "zone is not set — set it to your domain on Cloudflare, e.g. example.com",
    );
  }
  const zone = globalArgs.zone;
  if (
    host && zone && !ZONE_ID.test(zone) &&
    !host.endsWith(`.${zone.toLowerCase()}`)
  ) {
    errors.push(`${host} must be a subdomain of ${zone} (e.g. videos.${zone})`);
  }
  return errors;
}

/** Problems with the configured video files, found without hashing them. */
export async function videoProblems(globalArgs: GlobalArgs): Promise<string[]> {
  if (globalArgs.videos.length === 0) {
    return ["no videos configured — add entries to the videos list"];
  }
  let videos: ResolvedVideo[];
  try {
    videos = resolveVideos(globalArgs.videos);
  } catch (e) {
    return [e instanceof Error ? e.message : String(e)];
  }
  const errors: string[] = [];
  for (
    const [path, label] of videos.flatMap((
      v,
    ) => [
      [v.path, v.title],
      ...(v.posterPath ? [[v.posterPath, `${v.title} (poster)`]] : []),
    ])
  ) {
    try {
      const st = await Deno.stat(path);
      if (!st.isFile) errors.push(`${label}: ${path} is not a file`);
      else if (st.size === 0) errors.push(`${label}: ${path} is empty`);
      else if (st.size > MAX_OBJECT_BYTES) {
        errors.push(
          `${label}: ${path} is ${
            formatBytes(st.size)
          }; the limit is 300 MB per file`,
        );
      }
    } catch {
      errors.push(`${label}: ${path} does not exist or is unreadable`);
    }
  }
  return errors;
}

/** cf runs and is logged in with R2 access; returns the bucket listing. */
async function cfReady(
  globalArgs: GlobalArgs,
): Promise<{ errors: string[]; buckets: string[] }> {
  let out: CfOutput;
  try {
    out = await cfRun(globalArgs, [
      "r2",
      "buckets",
      "list",
      "--name-contains",
      globalArgs.bucket,
    ]);
  } catch (e) {
    return {
      errors: [e instanceof Error ? e.message : String(e)],
      buckets: [],
    };
  }
  if (out.code !== 0) {
    return {
      errors: [
        `cf cannot reach R2: ${
          summarise(out.stderr || out.stdout, globalArgs.apiToken)
        } — run \`cf auth login\``,
      ],
      buckets: [],
    };
  }
  try {
    const list = parseResponse(
      BucketListSchema,
      JSON.parse(out.stdout),
      "r2 buckets list",
    );
    return { errors: [], buckets: list.buckets.map((b) => b.name) };
  } catch (e) {
    return {
      errors: [e instanceof Error ? e.message : String(e)],
      buckets: [],
    };
  }
}

const result = (errors: string[]): CheckResult =>
  errors.length ? { pass: false, errors } : { pass: true };

/** Pre-flight checks; skip by label with --skip-check-label live|policy. */
export const checks = {
  "config-valid": {
    description:
      "publicUrl is https://<host> and, for setup, zone is set and contains the host",
    labels: ["policy"],
    appliesTo: ["setup", "publish"],
    execute: (context: CheckContext): Promise<CheckResult> =>
      Promise.resolve(
        result(
          configProblems(context.globalArgs, context.methodName === "setup"),
        ),
      ),
  },
  "cf-ready": {
    description: "The cf CLI runs and is logged in with access to R2",
    labels: ["live"],
    appliesTo: ["setup", "publish"],
    execute: async (context: CheckContext): Promise<CheckResult> =>
      result((await cfReady(context.globalArgs)).errors),
  },
  "videos-ready": {
    description:
      "Every video and poster exists, is a supported type and is 300 MB or less",
    labels: ["policy"],
    appliesTo: ["publish"],
    execute: async (context: CheckContext): Promise<CheckResult> =>
      result(await videoProblems(context.globalArgs)),
  },
  "bucket-exists": {
    description: "The bucket exists (run setup first)",
    labels: ["live"],
    appliesTo: ["publish"],
    execute: async (context: CheckContext): Promise<CheckResult> => {
      const { errors, buckets } = await cfReady(context.globalArgs);
      if (errors.length) return result(errors);
      return buckets.includes(context.globalArgs.bucket)
        ? { pass: true }
        : result([
          `bucket ${context.globalArgs.bucket} does not exist — run setup first`,
        ]);
    },
  },
};

// ------------------------------------------------------------------ model

export const model = {
  type: "@sntxrr/video-showcase",
  version: "2026.11.30.1",
  globalArguments: GlobalArgsSchema,
  checks,
  resources: {
    "plan": {
      description:
        "Objects the showcase needs, with local MD5, remote ETag and upload/unchanged",
      schema: PlanSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    "publish": {
      description: "What a publish uploaded (apply) or would upload (dry-run)",
      schema: PublishSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    "setup": {
      description:
        "What setup found and did: bucket, custom domain and serving rules",
      schema: SetupSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    "verification": {
      description: "HTTP checks of the live showcase",
      schema: VerificationSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    setup: {
      description:
        "One-time Cloudflare setup: create the bucket, attach publicUrl's host, add the serving rules; dry-run unless allowWrites and apply=true",
      arguments: SetupArgsSchema,
      execute: async (
        args: z.infer<typeof SetupArgsSchema>,
        context: MethodContext,
      ) => {
        const { globalArgs, logger } = context;
        logger.info("Checking Cloudflare setup for {url}", {
          url: globalArgs.publicUrl,
        });
        const { steps, writes, host, zoneName } = await planSetup(globalArgs);
        for (const s of steps.filter((s) => s.status !== "ok")) {
          logger.info("{status} {step}: {detail}", s);
        }
        const blocked = steps.filter((s) => s.status === "blocked");
        if (blocked.length) {
          throw new Error(
            `${blocked.length} step(s) blocked, nothing was changed: ${
              blocked.map((b) => `${b.step} — ${b.detail}`).join("; ")
            }`,
          );
        }
        const live = globalArgs.allowWrites && args.apply;
        if (live) {
          for (const w of writes) {
            await cfJson(globalArgs, w.argv);
            logger.info("Done: {label}", { label: w.label });
          }
        }
        const handle = await context.writeResource("setup", "setup", {
          mode: live ? "apply" : "dry-run",
          bucket: globalArgs.bucket,
          host,
          zone: zoneName,
          steps,
          setupAt: new Date().toISOString(),
        });
        if (!live && writes.length) {
          logger.info("Dry-run: {count} change(s) to make{why}", {
            count: writes.length,
            why: globalArgs.allowWrites
              ? " — run again with --input apply=true"
              : " — set allowWrites: true and run with --input apply=true",
          });
        } else if (!writes.length) {
          logger.info("Already set up: nothing to change");
        }
        return { dataHandles: [handle] };
      },
    },
    plan: {
      kind: "read",
      description:
        "Hash local files, render the gallery and diff against the bucket; read-only",
      arguments: PlanArgsSchema,
      execute: async (
        _args: z.infer<typeof PlanArgsSchema>,
        context: MethodContext,
      ) => {
        const { globalArgs, logger } = context;
        logger.info("Planning {count} video(s) against bucket {bucket}", {
          count: globalArgs.videos.length,
          bucket: globalArgs.bucket,
        });
        const { items, orphans } = await buildPlan(globalArgs);
        const uploads = items.filter((i) => i.action === "upload");
        const handle = await context.writeResource("plan", "plan", {
          bucket: globalArgs.bucket,
          publicUrl: globalArgs.publicUrl,
          items,
          uploads: uploads.length,
          uploadBytes: uploads.reduce((n, i) => n + i.bytes, 0),
          orphans,
          plannedAt: new Date().toISOString(),
        });
        logger.info(
          "{uploads} of {total} object(s) to upload ({bytes} bytes); {orphans} orphan(s)",
          {
            uploads: uploads.length,
            total: items.length,
            bytes: uploads.reduce((n, i) => n + i.bytes, 0),
            orphans: orphans.length,
          },
        );
        return { dataHandles: [handle] };
      },
    },
    publish: {
      description:
        "Upload new or changed objects through cf; dry-run unless allowWrites and apply=true",
      arguments: PublishArgsSchema,
      execute: async (
        args: z.infer<typeof PublishArgsSchema>,
        context: MethodContext,
      ) => {
        const { globalArgs, logger } = context;
        logger.info("Publishing to bucket {bucket}", {
          bucket: globalArgs.bucket,
        });
        const { items, orphans, pages } = await buildPlan(globalArgs);
        const order = uploadOrder(items);
        const skipped = items.filter((i) => i.action === "unchanged").map((
          i,
        ) => i.key);
        const live = globalArgs.allowWrites && args.apply;
        const uploaded: { key: string; bytes: number; etag: string }[] = [];
        const purged: string[] = [];
        const stale: string[] = [];

        if (live) {
          const stage = await Deno.makeTempDir({
            dir: await ensureDir(workDir(globalArgs)),
            prefix: "staged-",
          });
          try {
            for (const item of order) {
              let path = item.source;
              if (item.kind === "page") {
                path = `${stage}/${item.key.replaceAll("/", "_")}`;
                await Deno.writeFile(path, pages.get(item.key)!);
              }
              const res = await cfJson(globalArgs, [
                "r2",
                "objects",
                "put",
                item.key,
                "--bucket-name",
                globalArgs.bucket,
                "--body",
                `@${path}`,
              ]);
              const etag = normaliseEtag(
                parseResponse(PutObjectSchema, res, "r2 objects put").etag,
              );
              if (etag !== item.md5) {
                throw new Error(
                  `${item.key}: R2 ETag ${
                    etag || "(none)"
                  } != local MD5 ${item.md5} — the upload is corrupt; ${uploaded.length} object(s) before it were uploaded`,
                );
              }
              uploaded.push({ key: item.key, bytes: item.bytes, etag });
              logger.info("Uploaded {key} ({bytes} bytes)", {
                key: item.key,
                bytes: item.bytes,
              });
            }
          } finally {
            await Deno.remove(stage, { recursive: true }).catch(() => {});
          }
          const replaced = replacedUrls(globalArgs.publicUrl, order);
          if (replaced.length && globalArgs.zone) {
            await purgeUrls(globalArgs, replaced);
            purged.push(...replaced);
            logger.info("Purged {count} replaced URL(s) from the edge cache", {
              count: replaced.length,
            });
          } else if (replaced.length) {
            stale.push(...replaced);
            logger.warn(
              "{count} replaced URL(s) may stay cached at the edge until their TTL expires — set zone: {urls}",
              { count: replaced.length, urls: replaced.join(", ") },
            );
          }
        } else {
          logger.info(
            "Dry-run: would upload {count} object(s){why}",
            {
              count: order.length,
              why: globalArgs.allowWrites
                ? " — pass apply=true"
                : " — set allowWrites and pass apply=true",
            },
          );
        }
        if (orphans.length) {
          logger.warn(
            "{count} object(s) in the bucket are not in the manifest and were left in place: {keys}",
            { count: orphans.length, keys: orphans.join(", ") },
          );
        }
        const handle = await context.writeResource("publish", "publish", {
          bucket: globalArgs.bucket,
          mode: live ? "apply" : "dry-run",
          uploaded,
          skipped,
          pending: live ? [] : order.map((i) => i.key),
          purged,
          stale,
          orphans,
          publishedAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
    verify: {
      kind: "read",
      description:
        "HTTP-check the live showcase: status, Content-Type, size and Range support; read-only",
      arguments: VerifyArgsSchema,
      execute: async (
        args: z.infer<typeof VerifyArgsSchema>,
        context: MethodContext,
      ) => {
        const { globalArgs, logger } = context;
        const base = globalArgs.publicUrl.replace(/\/+$/, "");
        logger.info("Verifying {url}", { url: base });
        const videos = resolveVideos(globalArgs.videos);
        const targets: [
          string,
          { contentType: string; bytes?: number; range?: boolean },
        ][] = [
          [`${base}/`, { contentType: "text/html" }],
          [`${base}/index.html`, { contentType: "text/html" }],
          [`${base}/videos.json`, { contentType: "application/json" }],
        ];
        for (const v of videos) {
          let bytes: number | undefined;
          try {
            bytes = (await Deno.stat(v.path)).size;
          } catch { /* verify works without local files */ }
          targets.push([`${base}/${v.key}`, {
            contentType: contentTypeFor(v.key),
            bytes,
            range: true,
          }]);
          if (v.posterKey) {
            targets.push([`${base}/${v.posterKey}`, {
              contentType: contentTypeFor(v.posterKey),
            }]);
          }
        }
        const checks = await Promise.all(
          targets.map(([url, exp]) => checkUrl(url, exp, args.timeoutMs)),
        );
        const failed = checks.filter((c) => !c.ok);
        for (const c of failed) {
          logger.warn("FAIL {url}: {problem}", {
            url: c.url,
            problem: c.problem,
          });
        }
        if (failed.length) {
          throw new Error(
            `${failed.length} of ${checks.length} check(s) failed: ${
              failed.map((c) => `${c.url} — ${c.problem}`).join("; ")
            }`,
          );
        }
        const handle = await context.writeResource(
          "verification",
          "verification",
          {
            publicUrl: base,
            passed: true,
            checks,
            verifiedAt: new Date().toISOString(),
          },
        );
        logger.info("All {n} checks passed", { n: checks.length });
        return { dataHandles: [handle] };
      },
    },
  },
};
