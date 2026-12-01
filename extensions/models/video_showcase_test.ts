// extensions/models/video_showcase_test.ts
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20260923.37";
import {
  buildPlan,
  checks,
  checkUrl,
  configProblems,
  RETRY,
  videoProblems,
  contentTypeFor,
  escapeHtml,
  type GlobalArgs,
  type Item,
  MAX_OBJECT_BYTES,
  md5Bytes,
  md5File,
  model,
  normaliseEtag,
  renderFeed,
  renderIndex,
  LIST_PAGE,
  listRemote,
  replacedUrls,
  resolveVideos,
  showcaseRules,
  slugify,
  uploadOrder,
} from "./video_showcase.ts";

const TMP = await Deno.makeTempDir({ prefix: "vs-unit-" });

/**
 * A stand-in for the cf CLI. `r2 objects list` prints $STUB_DIR/remote.json;
 * `r2 objects put KEY ... --body @PATH` records the call and answers with the
 * file's MD5 as the ETag (or a wrong one when $STUB_DIR/corrupt exists).
 */
async function makeStub(): Promise<{ dir: string; bin: string }> {
  const dir = await Deno.makeTempDir({ dir: TMP, prefix: "stub-" });
  const bin = `${dir}/cf`;
  await Deno.writeTextFile(
    bin,
    `#!/usr/bin/env bash
set -euo pipefail
D="${dir}"
echo "$*" >> "$D/calls.log"
if [ "$1 $2 $3" = "r2 objects list" ]; then
  per=1000; after=""
  while [ $# -gt 0 ]; do
    case "$1" in --per-page) per="$2"; shift ;; --start-after) after="$2"; shift ;; esac; shift
  done
  { cat "$D/remote.json" 2>/dev/null || echo '[]'; } |
    jq -c --arg a "$after" --argjson n "$per" 'sort_by(.key) | map(select(.key > $a)) | .[:$n]'
  exit 0
fi
if [ "$1 $2 $3" = "r2 objects put" ]; then
  key="$4"; body=""
  while [ $# -gt 0 ]; do [ "$1" = "--body" ] && body="\${2#@}"; shift; done
  sum=$(md5 -q "$body" 2>/dev/null || md5sum "$body" | cut -d' ' -f1)
  [ -e "$D/corrupt" ] && sum=deadbeef
  printf '{"key":"%s","size":"%s","etag":"%s"}\\n' "$key" "$(wc -c < "$body" | tr -d ' ')" "$sum"
  exit 0
fi
if [ -f "$D/ratelimit" ] && [ ! -f "$D/ratelimit.done" ]; then
  touch "$D/ratelimit.done"; echo "APIError [10000] 429 Too Many Requests" >&2; exit 1
fi
if [ -f "$D/noauth" ]; then echo "APIError [10000] Authentication error" >&2; exit 1; fi
case "$1 $2 $3" in
  "zones list --name"|"zones get --zone")
    cat "$D/zone.json" 2>/dev/null || echo '[{"id":"0123456789abcdef0123456789abcdef","name":"example.com"}]'
    exit 0 ;;
  "r2 buckets list")
    cat "$D/buckets.json" 2>/dev/null || echo '{"buckets":[]}'
    exit 0 ;;
  "r2 buckets domains")
    if [ "$5" = "list" ]; then cat "$D/domains.json" 2>/dev/null || echo '{"domains":[]}'; else echo '{}'; fi
    exit 0 ;;
  "r2 buckets create"|"rulesets entrypoint update"|"rulesets rules create")
    echo '{}'; exit 0 ;;
  "rulesets entrypoint get")
    if [ -f "$D/rules-$4.json" ]; then cat "$D/rules-$4.json"; exit 0; fi
    echo "APIError [10003] could not find entrypoint ruleset in the $4 phase" >&2; exit 1 ;;
esac
if [ "$1 $2" = "cache purge" ]; then
  echo '{"id":"zone"}'
  exit 0
fi
echo "unexpected: $*" >&2; exit 2
`,
  );
  await Deno.chmod(bin, 0o755);
  return { dir, bin };
}

async function makeVideo(name: string, content: string): Promise<string> {
  const p = `${TMP}/${name}`;
  await Deno.writeTextFile(p, content);
  return p;
}

function args(over: Partial<GlobalArgs>): GlobalArgs {
  return {
    bucket: "test-bucket",
    publicUrl: "https://videos.example.com",
    siteTitle: "Test videos",
    siteDescription: "",
    videos: [],
    cfCommand: ["cf"],
    allowWrites: false,
    timeoutMs: 30_000,
    workDir: `${TMP}/work`,
    ...over,
  };
}

/** The context type every method's execute takes. */
type MethodCtx = Parameters<typeof model.methods.publish.execute>[1];

/** swamp's test context, with the last record per spec and the warning lines. */
function ctx(globalArgs: GlobalArgs, methodName = "run") {
  const t = createModelTestContext({ globalArgs, methodName });
  return {
    context: t.context as unknown as MethodCtx,
    resources: () => t.getWrittenResources(),
    get written(): Record<string, Record<string, unknown>> {
      return Object.fromEntries(
        t.getWrittenResources().map((r) => [r.specName, r.data as Record<string, unknown>]),
      );
    },
    get warnings(): string[] {
      return t.getLogsByLevel("warning").map((l) => l.message);
    },
  };
}

RETRY.baseMs = 0; // no real backoff in tests

Deno.test("slugify makes stable URL names", () => {
  assertEquals(
    slugify("Deploy to production with swamp via a streamdeck!"),
    "deploy-to-production-with-swamp-via-a-streamdeck",
  );
  assertEquals(slugify("  Café — déjà vu  "), "cafe-deja-vu");
  assertThrows(() => slugify("!!!"), Error, "empty slug");
});

Deno.test("contentTypeFor maps the served extensions", () => {
  assertEquals(contentTypeFor("videos/a.mp4"), "video/mp4");
  assertEquals(contentTypeFor("videos/a.WEBM"), "video/webm");
  assertEquals(contentTypeFor("index.html"), "text/html");
  assertEquals(contentTypeFor("posters/a.jpg"), "image/jpeg");
  assertEquals(contentTypeFor("x.bin"), "application/octet-stream");
});

Deno.test("resolveVideos derives keys and refuses bad input", () => {
  const [v] = resolveVideos([{
    file: "/x/A.MP4",
    title: "Hello World",
    description: "",
    links: [],
    poster: "/x/p.png",
  }]);
  assertEquals(v.key, "videos/hello-world.mp4");
  assertEquals(v.posterKey, "posters/hello-world.png");
  assertThrows(
    () =>
      resolveVideos([
        { file: "/a.mp4", title: "Same", description: "", links: [] },
        { file: "/b.mp4", title: "same!", description: "", links: [] },
      ]),
    Error,
    "share the slug",
  );
  assertThrows(
    () =>
      resolveVideos([{
        file: "/a.mov",
        title: "t",
        description: "",
        links: [],
      }]),
    Error,
    ".mp4",
  );
});

Deno.test("escapeHtml neutralises markup in titles and descriptions", () => {
  assertEquals(
    escapeHtml(`<script>"x"&'y'</script>`),
    "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;",
  );
  const videos = resolveVideos([{
    file: "/a.mp4",
    title: "<img src=x onerror=alert(1)>",
    slug: "evil",
    description: "a\nb",
    links: [{ label: "YT", url: "https://example.com/?a=1&b=2" }],
  }]);
  const html = renderIndex(
    { siteTitle: "T", siteDescription: "" },
    videos,
    new Map(),
  );
  assert(!html.includes("<img src=x"));
  assertStringIncludes(html, "a<br>b");
  assertStringIncludes(html, "https://example.com/?a=1&amp;b=2");
});

Deno.test("renderIndex and renderFeed list newest first with absolute feed URLs", () => {
  const videos = resolveVideos([
    { file: "/o.mp4", title: "Old", date: "2026-01-01", description: "", links: [] },
    { file: "/n.mp4", title: "New", date: "2026-11-01", description: "", links: [] },
  ]);
  const html = renderIndex({ siteTitle: "T", siteDescription: "" }, videos, new Map());
  assert(html.indexOf('id="new"') < html.indexOf('id="old"'));
  const feed = JSON.parse(
    renderFeed(
      { siteTitle: "T", publicUrl: "https://v.example.com/" },
      videos,
      new Map([["videos/new.mp4", 42]]),
    ),
  );
  assertEquals(feed.videos[0].url, "https://v.example.com/videos/new.mp4");
  assertEquals(feed.videos[0].bytes, 42);
  assertEquals(feed.videos[1].page, "https://v.example.com/#old");
});

Deno.test("md5File matches md5Bytes", async () => {
  const p = await makeVideo("hash.mp4", "hello\u0000world");
  assertEquals(
    await md5File(p),
    md5Bytes(new TextEncoder().encode("hello\u0000world")),
  );
});

Deno.test("normaliseEtag strips quotes and weak prefixes", () => {
  assertEquals(normaliseEtag('"ABC"'), "abc");
  assertEquals(normaliseEtag('W/"abc"'), "abc");
});

Deno.test("uploadOrder puts media first and index.html last", () => {
  const item = (key: string, kind: Item["kind"]): Item => ({
    key,
    kind,
    source: "",
    bytes: 1,
    md5: "",
    contentType: "",
    remoteEtag: null,
    action: "upload",
  });
  const order = uploadOrder([
    item("index.html", "page"),
    item("videos.json", "page"),
    item("posters/a.jpg", "poster"),
    item("videos/a.mp4", "video"),
    { ...item("videos/b.mp4", "video"), action: "unchanged" },
  ]).map((i) => i.key);
  assertEquals(order, [
    "videos/a.mp4",
    "posters/a.jpg",
    "videos.json",
    "index.html",
  ]);
});

Deno.test("buildPlan refuses missing files and marks unchanged objects", async () => {
  const stub = await makeStub();
  const file = await makeVideo("plan.mp4", "video-bytes");
  const ga = args({
    cfCommand: [stub.bin],
    videos: [{ file, title: "Plan", description: "", links: [] }],
  });
  await Deno.writeTextFile(
    `${stub.dir}/remote.json`,
    JSON.stringify([
      { key: "videos/plan.mp4", etag: await md5File(file), size: 11 },
      { key: "videos/gone.mp4", etag: "x", size: 1 },
    ]),
  );
  const { items, orphans } = await buildPlan(ga);
  const byKey = Object.fromEntries(items.map((i) => [i.key, i.action]));
  assertEquals(byKey["videos/plan.mp4"], "unchanged");
  assertEquals(byKey["index.html"], "upload");
  assertEquals(orphans, ["videos/gone.mp4"]);

  await assertRejects(
    () =>
      buildPlan(args({
        cfCommand: [stub.bin],
        videos: [{ file: `${TMP}/nope.mp4`, title: "N", description: "", links: [] }],
      })),
    Error,
    "does not exist",
  );
});

Deno.test("buildPlan refuses files over the 300 MB upload limit", async () => {
  const stub = await makeStub();
  const big = `${TMP}/big.mp4`;
  const f = await Deno.open(big, { create: true, write: true });
  await f.truncate(MAX_OBJECT_BYTES + 1); // sparse: no real disk use
  f.close();
  await assertRejects(
    () =>
      buildPlan(args({
        cfCommand: [stub.bin],
        videos: [{ file: big, title: "Big", description: "", links: [] }],
      })),
    Error,
    "300 MB",
  );
  await Deno.remove(big);
});

Deno.test("publish is a dry-run unless allowWrites and apply are both set", async () => {
  const stub = await makeStub();
  const file = await makeVideo("dry.mp4", "dry-bytes");
  const videos = [{ file, title: "Dry", description: "", links: [] }];

  for (const [allowWrites, apply] of [[false, true], [true, false]]) {
    const c = ctx(args({ cfCommand: [stub.bin], videos, allowWrites }));
    await model.methods.publish.execute({ apply }, c.context);
    assertEquals(c.written.publish.mode, "dry-run");
    assertEquals((c.written.publish.pending as string[]).length, 3);
  }
  const log = await Deno.readTextFile(`${stub.dir}/calls.log`);
  assert(!log.includes("objects put"), "a dry-run must not upload");
});

Deno.test("publish uploads media before pages and checks every ETag", async () => {
  const stub = await makeStub();
  const file = await makeVideo("live.mp4", "live-bytes");
  const videos = [{ file, title: "Live", description: "", links: [] }];
  const c = ctx(args({ cfCommand: [stub.bin], videos, allowWrites: true }));
  await model.methods.publish.execute({ apply: true }, c.context);
  assertEquals(c.written.publish.mode, "apply");
  const keys = (c.written.publish.uploaded as { key: string }[]).map((u) => u.key);
  assertEquals(keys, ["videos/live.mp4", "videos.json", "index.html"]);
  const puts = (await Deno.readTextFile(`${stub.dir}/calls.log`))
    .split("\n")
    .filter((l) => l.includes("objects put"));
  assert(puts.every((l) => l.includes("--body @/")), "body is passed as @file");

  await Deno.writeTextFile(`${stub.dir}/corrupt`, "");
  await assertRejects(
    () =>
      model.methods.publish.execute(
        { apply: true },
        ctx(args({ cfCommand: [stub.bin], videos, allowWrites: true })).context,
      ),
    Error,
    "corrupt",
  );
});

function fakeFetch(
  status: number,
  headers: Record<string, string>,
): typeof fetch {
  return (() => Promise.resolve(new Response("ok", { status, headers }))) as typeof fetch;
}

Deno.test("checkUrl requires 206 and the right Content-Type", async () => {
  const ok = await checkUrl(
    "https://v/videos/a.mp4",
    { contentType: "video/mp4", bytes: 100, range: true },
    1000,
    fakeFetch(206, { "content-type": "video/mp4", "content-range": "bytes 0-1/100" }),
  );
  assert(ok.ok, ok.problem ?? "");

  const noRange = await checkUrl(
    "https://v/videos/a.mp4",
    { contentType: "video/mp4", range: true },
    1000,
    fakeFetch(200, { "content-type": "video/mp4" }),
  );
  assertStringIncludes(noRange.problem!, "206");

  const wrongSize = await checkUrl(
    "https://v/videos/a.mp4",
    { contentType: "video/mp4", bytes: 99, range: true },
    1000,
    fakeFetch(206, { "content-type": "video/mp4", "content-range": "bytes 0-1/100" }),
  );
  assertStringIncludes(wrongSize.problem!, "size");

  const octet = await checkUrl(
    "https://v/",
    { contentType: "text/html" },
    1000,
    fakeFetch(200, { "content-type": "application/octet-stream" }),
  );
  assertStringIncludes(octet.problem!, "transform rule");

  const html = await checkUrl(
    "https://v/",
    { contentType: "text/html" },
    1000,
    fakeFetch(200, { "content-type": "text/html; charset=utf-8" }),
  );
  assert(html.ok);
});

Deno.test("replacedUrls lists only overwritten objects, plus / when the page changes", () => {
  const item = (key: string, remoteEtag: string | null): Item => ({
    key,
    kind: key.endsWith(".mp4") ? "video" : "page",
    source: "",
    bytes: 1,
    md5: "",
    contentType: "",
    remoteEtag,
    action: "upload",
  });
  assertEquals(
    replacedUrls("https://v.example.com/", [
      item("videos/new.mp4", null),
      item("videos/old.mp4", "abc"),
      item("index.html", "def"),
    ]),
    [
      "https://v.example.com/videos/old.mp4",
      "https://v.example.com/index.html",
      "https://v.example.com/",
    ],
  );
  assertEquals(replacedUrls("https://v", [item("videos/new.mp4", null)]), []);
});

Deno.test("publish purges replaced URLs with zone, and reports them stale without it", async () => {
  const stub = await makeStub();
  const file = await makeVideo("purge.mp4", "new-bytes");
  const videos = [{ file, title: "Purge", description: "", links: [] }];
  // An older copy of the video and page are already in the bucket.
  await Deno.writeTextFile(
    `${stub.dir}/remote.json`,
    JSON.stringify([
      { key: "videos/purge.mp4", etag: "0ld", size: 3 },
      { key: "index.html", etag: "0ld", size: 3 },
    ]),
  );

  const without = ctx(args({ cfCommand: [stub.bin], videos, allowWrites: true }));
  await model.methods.publish.execute({ apply: true }, without.context);
  assertEquals(without.written.publish.purged, []);
  assertEquals(without.written.publish.stale, [
    "https://videos.example.com/videos/purge.mp4",
    "https://videos.example.com/index.html",
    "https://videos.example.com/",
  ]);
  assert(without.warnings.some((w) => w.includes("zone")));
  assert(!(await Deno.readTextFile(`${stub.dir}/calls.log`)).includes("cache purge"));

  const withZone = ctx(args({
    cfCommand: [stub.bin],
    videos,
    allowWrites: true,
    zone: "example.com",
  }));
  await model.methods.publish.execute({ apply: true }, withZone.context);
  assertEquals((withZone.written.publish.purged as string[]).length, 3);
  assertEquals(withZone.written.publish.stale, []);
  const purge = (await Deno.readTextFile(`${stub.dir}/calls.log`))
    .split("\n").find((l) => l.startsWith("cache purge"))!;
  assertStringIncludes(purge, "--zone 0123456789abcdef0123456789abcdef --force");
  assertStringIncludes(purge, "https://videos.example.com/videos/purge.mp4");

  // A dry-run never purges.
  await Deno.remove(`${stub.dir}/calls.log`);
  await model.methods.publish.execute(
    { apply: false },
    ctx(args({ cfCommand: [stub.bin], videos, allowWrites: true, zone: "example.com" })).context,
  );
  assert(!(await Deno.readTextFile(`${stub.dir}/calls.log`)).includes("cache purge"));
});

// ------------------------------------------------------------------ setup

const ZID = "0123456789abcdef0123456789abcdef";
const RS1 = "11111111111111111111111111111111";
const RS2 = "22222222222222222222222222222222";

function setupArgs(stubBin: string, over: Partial<GlobalArgs> = {}) {
  return args({ cfCommand: [stubBin], zone: "example.com", ...over });
}

async function writesLogged(dir: string): Promise<string[]> {
  const log = await Deno.readTextFile(`${dir}/calls.log`).catch(() => "");
  return log.split("\n").filter((l) =>
    /^(r2 buckets create|r2 buckets domains custom create|rulesets entrypoint update|rulesets rules create)/
      .test(l)
  );
}

Deno.test("showcaseRules: five rules, scoped to the host, values built from the extension", () => {
  const { headers, root } = showcaseRules("videos.example.com");
  assertEquals(headers.length + root.length, 5);
  const set = (r: { action_parameters: Record<string, unknown> }) =>
    (r.action_parameters.headers as Record<string, Record<string, string>>)["Content-Type"];
  assertEquals(set(headers[0]).value, "text/html; charset=utf-8");
  assertEquals(set(headers[2]).expression, 'concat("video/", http.request.uri.path.extension)');
  assertEquals(set(headers[3]).expression, 'concat("image/", http.request.uri.path.extension)');
  assertStringIncludes(headers[2].expression, 'http.request.uri.path.extension in {"mp4" "webm"}');
  assertEquals(root[0].action_parameters, { uri: { path: { value: "/index.html" } } });
  for (const r of [...headers, ...root]) {
    assert(r.expression.startsWith('http.host eq "videos.example.com" and '));
    assert(r.description.startsWith("video-showcase videos.example.com: "));
  }
});

Deno.test("stored keys use the extension that names the type", () => {
  const [v] = resolveVideos([{ file: "/a.M4V", title: "A", description: "", links: [], poster: "/p.JPG" }]);
  assertEquals(v.key, "videos/a.mp4");
  assertEquals(v.posterKey, "posters/a.jpeg");
  assertEquals(contentTypeFor(v.key), "video/mp4");
  assertEquals(contentTypeFor(v.posterKey!), "image/jpeg");
});

Deno.test("setup on a fresh account: dry-run plans everything and writes nothing", async () => {
  const stub = await makeStub();
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await model.methods.setup.execute({ apply: false }, c.context);
  const steps = c.written.setup.steps as { step: string; status: string }[];
  assertEquals(steps.map((s) => s.status), ["create", "create", "create", "create"]);
  assertEquals(c.written.setup.mode, "dry-run");
  assertEquals(await writesLogged(stub.dir), []);
});

Deno.test("setup on a fresh account: apply creates bucket, domain and both rule sets in order", async () => {
  const stub = await makeStub();
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await model.methods.setup.execute({ apply: true }, c.context);
  assertEquals(c.written.setup.mode, "apply");
  const w = await writesLogged(stub.dir);
  assertEquals(w.length, 4);
  assert(w[0].startsWith("r2 buckets create --name test-bucket"));
  assert(w[1].startsWith("r2 buckets domains custom create test-bucket --body"));
  assertStringIncludes(w[1], `"zoneId":"${ZID}"`);
  assertStringIncludes(w[1], '"domain":"videos.example.com"');
  assert(w[2].startsWith(`rulesets entrypoint update http_response_headers_transform --zone ${ZID}`));
  assert(w[3].startsWith(`rulesets entrypoint update http_request_transform --zone ${ZID}`));
});

Deno.test("setup needs both allowWrites and apply to write", async () => {
  const stub = await makeStub();
  await model.methods.setup.execute(
    { apply: true },
    ctx(setupArgs(stub.bin, { allowWrites: false })).context,
  );
  assertEquals(await writesLogged(stub.dir), []);
});

Deno.test("setup when already set up changes nothing", async () => {
  const stub = await makeStub();
  const { headers, root } = showcaseRules("videos.example.com");
  await Deno.writeTextFile(`${stub.dir}/buckets.json`, JSON.stringify({ buckets: [{ name: "test-bucket" }] }));
  await Deno.writeTextFile(
    `${stub.dir}/domains.json`,
    JSON.stringify({ domains: [{ domain: "videos.example.com", status: { ownership: "active", ssl: "active" } }] }),
  );
  await Deno.writeTextFile(`${stub.dir}/rules-http_response_headers_transform.json`, JSON.stringify({ id: RS1, rules: headers.map((r) => ({ ...r, id: "x", version: "1" })) }));
  await Deno.writeTextFile(`${stub.dir}/rules-http_request_transform.json`, JSON.stringify({ id: RS2, rules: root }));
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await model.methods.setup.execute({ apply: true }, c.context);
  const steps = c.written.setup.steps as { status: string }[];
  assert(steps.every((s) => s.status === "ok"), JSON.stringify(steps));
  assertEquals(await writesLogged(stub.dir), []);
});

Deno.test("setup adds missing rules one at a time and keeps the zone's other rules", async () => {
  const stub = await makeStub();
  const { headers } = showcaseRules("videos.example.com");
  const other = { description: "someone else's rule", expression: "true", action: "rewrite", action_parameters: {} };
  await Deno.writeTextFile(`${stub.dir}/buckets.json`, JSON.stringify({ buckets: [{ name: "test-bucket" }] }));
  await Deno.writeTextFile(`${stub.dir}/domains.json`, JSON.stringify({ domains: [{ domain: "videos.example.com" }] }));
  // Existing headers ruleset: someone else's rule plus 3 of the 4 showcase rules.
  await Deno.writeTextFile(
    `${stub.dir}/rules-http_response_headers_transform.json`,
    JSON.stringify({ id: RS1, rules: [other, ...headers.slice(0, 3)] }),
  );
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await model.methods.setup.execute({ apply: true }, c.context);
  const w = await writesLogged(stub.dir);
  assertEquals(w.length, 2, w.join("\n"));
  assert(w[0].startsWith(`rulesets rules create ${RS1} --zone ${ZID} --body`), w[0]);
  assertStringIncludes(w[0], "Content-Type for posters");
  assert(!w.some((l) => l.startsWith("rulesets entrypoint update http_response_headers_transform")),
    "an existing ruleset must never be replaced");
  assert(w[1].startsWith("rulesets entrypoint update http_request_transform"));
});

Deno.test("setup refuses to overwrite a showcase rule that was changed, and writes nothing", async () => {
  const stub = await makeStub();
  const { headers } = showcaseRules("videos.example.com");
  const changed = headers.map((r, i) => i === 2 ? { ...r, expression: "true" } : r);
  await Deno.writeTextFile(
    `${stub.dir}/rules-http_response_headers_transform.json`,
    JSON.stringify({ id: RS1, rules: changed }),
  );
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await assertRejects(
    () => model.methods.setup.execute({ apply: true }, c.context),
    Error,
    "Content-Type for videos — a rule with this name exists but does something different",
  );
  assertEquals(await writesLogged(stub.dir), []);
  assertEquals(c.resources(), [], "a blocked setup writes no record");
});

Deno.test("setup refuses a host outside the zone and a missing zone", async () => {
  const stub = await makeStub();
  await assertRejects(
    () => model.methods.setup.execute({ apply: false }, ctx(setupArgs(stub.bin, { publicUrl: "https://videos.other.org" })).context),
    Error,
    "subdomain of your zone",
  );
  await assertRejects(
    () => model.methods.setup.execute({ apply: false }, ctx(setupArgs(stub.bin, { publicUrl: "https://example.com" })).context),
    Error,
    "subdomain of your zone",
  );
  await assertRejects(
    () => model.methods.setup.execute({ apply: false }, ctx(args({ cfCommand: [stub.bin] })).context),
    Error,
    "zone is not set",
  );
});

Deno.test("setup: a second showcase on the same zone adds its own five rules", async () => {
  const stub = await makeStub();
  const { headers, root } = showcaseRules("videos.example.com");
  await Deno.writeTextFile(`${stub.dir}/rules-http_response_headers_transform.json`, JSON.stringify({ id: RS1, rules: headers }));
  await Deno.writeTextFile(`${stub.dir}/rules-http_request_transform.json`, JSON.stringify({ id: RS2, rules: root }));
  const other = ctx(setupArgs(stub.bin, { allowWrites: true, bucket: "talks", publicUrl: "https://talks.example.com" }));
  await model.methods.setup.execute({ apply: true }, other.context);
  const adds = (await writesLogged(stub.dir)).filter((l) => l.startsWith("rulesets rules create"));
  assertEquals(adds.length, 5);
  assert(adds.every((l) => l.includes("talks.example.com")));
  assert(!(await writesLogged(stub.dir)).some((l) => l.startsWith("rulesets entrypoint update")), "existing rulesets are never replaced");
});

Deno.test("listRemote pages past the first 1000 objects", async () => {
  const stub = await makeStub();
  const objs = Array.from({ length: LIST_PAGE + 7 }, (_, i) => ({
    key: `videos/v${String(i).padStart(5, "0")}.mp4`,
    etag: "e",
    size: 1,
  }));
  await Deno.writeTextFile(`${stub.dir}/remote.json`, JSON.stringify(objs));
  const got = await listRemote(args({ cfCommand: [stub.bin] }));
  assertEquals(got.size, LIST_PAGE + 7);
  const calls = (await Deno.readTextFile(`${stub.dir}/calls.log`)).split("\n").filter((l) => l.startsWith("r2 objects list"));
  assertEquals(calls.length, 2);
  assertStringIncludes(calls[1], "--start-after videos/v00999.mp4");
});

// ------------------------------------------------------------- review fixes

Deno.test("verify fails before writing, and names every failing URL", async () => {
  const c = ctx(args({
    publicUrl: "https://127.0.0.1:9",
    videos: [{ file: "/a.mp4", title: "A", description: "", links: [] }],
  }));
  await assertRejects(
    () => model.methods.verify.execute({ timeoutMs: 2000 }, c.context),
    Error,
    "https://127.0.0.1:9/videos/a.mp4",
  );
  assertEquals(c.resources(), [], "a failed verify writes no record");
});

Deno.test("cf calls retry a 429 and then succeed", async () => {
  const stub = await makeStub();
  await Deno.writeTextFile(`${stub.dir}/ratelimit`, "");
  const c = ctx(setupArgs(stub.bin, { allowWrites: true }));
  await model.methods.setup.execute({ apply: false }, c.context);
  const zoneCalls = (await Deno.readTextFile(`${stub.dir}/calls.log`)).split("\n")
    .filter((l) => l.startsWith("zones list"));
  assertEquals(zoneCalls.length, 2, "the rate-limited call was retried once");
});

Deno.test("an unexpected Cloudflare response fails with the command and field", async () => {
  const stub = await makeStub();
  await Deno.writeTextFile(`${stub.dir}/zone.json`, JSON.stringify([{ id: "not-an-id", name: "example.com" }]));
  await assertRejects(
    () => model.methods.setup.execute({ apply: false }, ctx(setupArgs(stub.bin)).context),
    Error,
    "unexpected response from cf zones list: id:",
  );
});

Deno.test("zone must look like a domain or a zone ID", () => {
  const parse = (zone: string) => model.globalArguments.safeParse({ bucket: "b-1", publicUrl: "https://v.example.com", zone }).success;
  assert(parse("example.com"));
  assert(parse("0123456789abcdef0123456789abcdef"));
  assert(!parse("example"));
  assert(!parse("--zone=evil"));
});

Deno.test("check config-valid", async () => {
  const run = (over: Partial<GlobalArgs>, method: string) =>
    checks["config-valid"].execute({ globalArgs: args(over), methodName: method });
  assertEquals(await run({ zone: "example.com" }, "setup"), { pass: true });
  assertEquals((await run({}, "setup")).pass, false);
  assertEquals(await run({}, "publish"), { pass: true }, "publish works without zone");
  const bad = await run({ zone: "example.com", publicUrl: "https://videos.other.org/x" }, "setup");
  assertEquals(bad.pass, false);
  assert(bad.errors!.some((e) => e.includes("no path")));
  assert(bad.errors!.some((e) => e.includes("subdomain of example.com")));
  assertEquals(configProblems(args({ publicUrl: "http://v.example.com" }), false), ["publicUrl must start with https://"]);
});

Deno.test("check videos-ready", async () => {
  const file = await makeVideo("ready.mp4", "x");
  assertEquals(await videoProblems(args({ videos: [{ file, title: "R", description: "", links: [] }] })), []);
  const missing = await videoProblems(args({ videos: [{ file: `${TMP}/gone.mp4`, title: "G", description: "", links: [] }] }));
  assertStringIncludes(missing[0], "does not exist");
  assertStringIncludes((await videoProblems(args({})))[0], "no videos configured");
});

Deno.test("checks cf-ready and bucket-exists", async () => {
  const stub = await makeStub();
  const ga = args({ cfCommand: [stub.bin] });
  assertEquals((await checks["bucket-exists"].execute({ globalArgs: ga })).errors, ["bucket test-bucket does not exist — run setup first"]);
  await Deno.writeTextFile(`${stub.dir}/buckets.json`, JSON.stringify({ buckets: [{ name: "test-bucket" }] }));
  assertEquals(await checks["bucket-exists"].execute({ globalArgs: ga }), { pass: true });
  assertEquals(await checks["cf-ready"].execute({ globalArgs: ga }), { pass: true });
  await Deno.writeTextFile(`${stub.dir}/noauth`, "");
  const r = await checks["cf-ready"].execute({ globalArgs: ga });
  assertEquals(r.pass, false);
  assertStringIncludes(r.errors![0], "cf auth login");
  const missing = await checks["cf-ready"].execute({ globalArgs: args({ cfCommand: ["no-such-cf-binary"] }) });
  assertStringIncludes(missing.errors![0], "not found on PATH");
});
