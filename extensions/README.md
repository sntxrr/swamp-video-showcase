# @sntxrr/video-showcase

Host your own videos on your own domain — no YouTube — using Cloudflare R2 and
swamp. You end up with:

- a gallery page at `https://videos.example.com/`
- a permanent link for every video, e.g.
  `https://videos.example.com/videos/my-first-video.mp4`, that plays and seeks
  in any browser
- one command to publish new videos, and one to check the site works

R2 has no bandwidth (egress) charges, so viewers watching your videos cost you
nothing beyond storage. See [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

**Time:** about 20 minutes. **Every command below is copy-paste.**

---

## Before you start

You need:

| what                                  | why                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| A Cloudflare account with R2 enabled  | where the videos live (enable R2 once in the dashboard: **R2 Object Storage → Overview**) |
| A domain **on Cloudflare**            | the videos are served from a subdomain of it, e.g. `videos.example.com` ([why](#why-a-domain)) |
| [swamp](https://swamp-club.com)       | runs everything                                                                            |
| Node.js 18+                           | installs Cloudflare's `cf` CLI                                                             |
| Videos as `.mp4`, 300 MB or less each | the upload limit ([how to shrink one](#my-video-is-over-300-mb))                           |

## Step 1 — Set your names

Pick a bucket name and the address your videos will live at. Paste this into
your terminal, changing the three values. Every later step uses them.

```bash
export ZONE=example.com             # your domain on Cloudflare
export DOMAIN=videos.example.com    # the address for your videos (a subdomain of ZONE)
export BUCKET=my-videos             # lowercase letters, numbers and dashes
```

> If you close the terminal, paste this block again before continuing.

## Step 2 — Install the Cloudflare CLI and log in

```bash
npm install -g cf
cf auth login
```

A browser window opens; approve it. You should see `Successfully logged in.`

## Step 3 — Create a swamp repo for your videos

```bash
mkdir my-videos && cd my-videos
swamp repo init
swamp extension pull @sntxrr/video-showcase
```

## Step 4 — Create your showcase

```bash
swamp behavior create @sntxrr/video-showcase showcase \
  --global-arg bucket="$BUCKET" \
  --global-arg publicUrl="https://$DOMAIN" \
  --global-arg zone="$ZONE" \
  --global-arg allowWrites=true \
  --global-arg "siteTitle=My videos"
```

`allowWrites=true` lets it make changes, but every change still needs
`--input apply=true`. Without that you get a dry-run that only reports what it
would do.

## Step 5 — Set up Cloudflare (one command)

First see what it will do — nothing is changed:

```bash
swamp behavior run showcase setup
```

On a domain with no rules yet, you should see four lines starting with `create`:

- `create bucket` — the R2 bucket that holds your videos
- `create domain` — puts the bucket at your `DOMAIN` (and creates its DNS record)
- `create rules http_response_headers_transform` — tells browsers each file's
  real type, so videos play instead of downloading
- `create rules http_request_transform` — makes `https://$DOMAIN/` show your
  gallery

If your domain already has rules of these kinds, the two `create rules` lines
are replaced by five `add rule` lines instead (see the note below).

Then do it:

```bash
swamp behavior run showcase setup --input apply=true
```

Run the first command again: it should say `Already set up: nothing to
change`. `setup` is always safe to re-run.

> **Already have rules on your domain?** `setup` never replaces them. It adds
> its own rules alongside yours, each named `video-showcase <your DOMAIN>: …`.
> If one of those exists but was changed, `setup` stops, changes nothing, and
> tells you which rule to fix.

> **Rule limits.** A showcase uses **5** Transform Rules. Cloudflare's Free
> plan allows **10 per domain in total**, so on Free you can run two showcases
> on one domain, or one alongside up to five rules of your own. Paid plans allow
> more. If you hit the limit, `setup` stops with Cloudflare's error; free up
> rules (or upgrade) and run it again. It picks up where it stopped.

`setup` also repairs: if the `video-showcase` rules are ever removed (for
example by someone editing rules on your domain), run step 5 again to put them
back.

## Step 6 — Describe your videos

Open `models/@sntxrr/video-showcase/showcase.yaml` in any editor and
replace the line `videos: []` with your videos:

```yaml
videos:
  - file: ~/Movies/my-first-video.mp4 # path on your computer
    title: My first video
    slug: my-first-video # the link name: /videos/my-first-video.mp4
    date: "2026-11-30"
    description: What this video shows.
    links: # optional
      - label: YouTube
        url: https://youtu.be/...
  - file: ~/Movies/another-one.mp4
    title: Another one
```

Only `file` and `title` are required. Set `slug` yourself if you want a short
link; once a video is published, keep its slug the same so its link never
changes. You can also set `siteDescription:` for a line under the page title.

Check the file:

```bash
swamp behavior validate showcase
```

## Step 7 — Publish

See what will be uploaded (nothing is sent):

```bash
swamp behavior run showcase plan
```

The line under `Executing` reads like `4 of 4 object(s) to upload` (your
videos, plus the gallery page and its list). Then upload:

```bash
swamp behavior run showcase publish --input apply=true
```

Each file is checked after upload — if Cloudflare's copy doesn't match your
file exactly, the run fails and says which one.

## Step 8 — Check it works

```bash
swamp behavior run showcase verify
```

`passed: true` means the gallery shows as a web page, and every video is
served as a video browsers can play and skip through. Open
`https://$DOMAIN/` to see it.

**Your videos are live.** 🎉

---

## Adding a video later

1. Add an entry under `videos:` in `models/@sntxrr/video-showcase/showcase.yaml`.
2. Run:

   ```bash
   cf auth login        # refreshes the login if it has expired
   swamp behavior run showcase plan
   swamp behavior run showcase publish --input apply=true
   swamp behavior run showcase verify
   ```

Only new or changed files upload. If you replace a video with a new version,
`publish` also clears Cloudflare's cache for it, so viewers get the new one
straight away.

Removing an entry does **not** delete the video from your bucket — links you
shared keep working. `plan` lists such files as `orphans`.

## Troubleshooting

| what you see                                                    | what to do                                                                                                       |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The page **downloads** instead of showing                       | The serving rules are missing — `verify` says `add the Content-Type transform rule`. Run step 5 again.           |
| `verify` says `size … != local … bytes`                         | An old copy is still cached. Make sure `zone` is set in `showcase.yaml`, then publish again.                     |
| `… at most 300 MB per object`                                   | See [below](#my-video-is-over-300-mb).                                                                           |
| `Failed to automatically retrieve account IDs` or an auth error | Run `cf auth login` again.                                                                                       |
| `"cf" was not found on PATH`                                    | Redo step 2, or open a new terminal.                                                                             |
| `Dry-run: would upload …`                                       | You left out `--input apply=true`, or `allowWrites` is not `true` in `showcase.yaml`.                            |

### My video is over 300 MB

Re-encode it. With [ffmpeg](https://ffmpeg.org), this gives a 720p file of
roughly 5–10 MB per minute that starts playing immediately:

```bash
ffmpeg -i big.mov -vf "scale=-2:720" -c:v libx264 -crf 23 -preset slow \
  -c:a aac -b:a 128k -movflags +faststart small.mp4
```

### Why a domain?

R2's free `r2.dev` link is Cloudflare's own domain, so `setup` can't add its
rules to it — browsers would download the gallery instead of showing it. It is
also rate-limited. A subdomain of a domain you already have on Cloudflare
avoids both.

---

## Reference

### What gets published

| file             | what                                                |
| ---------------- | --------------------------------------------------- |
| `index.html`     | the gallery: one card per video, newest first       |
| `videos.json`    | a machine-readable list of the videos               |
| `videos/<slug>`  | each video                                          |
| `posters/<slug>` | optional preview image per video (`poster:` field) |

### Methods

| method    | changes anything?                      | does                                                                            |
| --------- | -------------------------------------- | ------------------------------------------------------------------------------- |
| `setup`   | only with `allowWrites` + `apply=true` | one-time: creates the bucket, attaches your domain, adds the serving rules      |
| `plan`    | no                                     | compares your files with the bucket; lists what would upload                    |
| `publish` | only with `allowWrites` + `apply=true` | uploads new or changed files, checks each one, clears replaced ones from cache |
| `verify`  | no                                     | loads every URL and checks status, type, size and seeking                       |

### Settings (`globalArguments` in `showcase.yaml`)

| setting           | required | meaning                                                                       |
| ----------------- | -------- | ----------------------------------------------------------------------------- |
| `bucket`          | yes      | the R2 bucket                                                                 |
| `publicUrl`       | yes      | `https://` + your `DOMAIN`                                                    |
| `videos`          | yes      | the list from step 6                                                          |
| `siteTitle`       | no       | page title (default `Videos`)                                                 |
| `siteDescription` | no       | line under the title                                                          |
| `zone`            | yes      | your domain on Cloudflare (or its zone ID); used by `setup`, and by `publish` to clear replaced files from the cache |
| `allowWrites`     | no       | must be `true` for `publish` to upload                                        |
| `apiToken`        | no       | use an API token (stored in a swamp vault) instead of `cf auth login`         |
| `accountId`       | no       | only if your login cannot list accounts                                       |

### Pre-flight checks

Before `setup` and `publish`, swamp runs these checks and stops with a clear
message if one fails:

| check           | label    | before             | catches                                                         |
| --------------- | -------- | ------------------ | --------------------------------------------------------------- |
| `config-valid`  | `policy` | `setup`, `publish` | a bad `publicUrl`, a missing `zone`, a domain outside the zone  |
| `cf-ready`      | `live`   | `setup`, `publish` | `cf` not installed, or the login expired                        |
| `videos-ready`  | `policy` | `publish`          | missing, empty, unsupported or over-300 MB files                |
| `bucket-exists` | `live`   | `publish`          | publishing before `setup` has run                               |

Skip them with `--skip-check-label live` (or `policy`) if you need to.

### What it runs

The extension starts Cloudflare's `cf` CLI as a subprocess — never a shell —
with arguments it has validated: the bucket name and zone against their
formats, object keys built from validated slugs, and IDs taken from
schema-checked Cloudflare responses. `cf` runs in
`~/.cache/swamp-video-showcase`, so the account cache it writes never lands in
your repo. These are the only commands it runs:

| command                                                        | used by                       | changes anything? |
| -------------------------------------------------------------- | ----------------------------- | ----------------- |
| `cf zones list --name` / `cf zones get --zone`                 | `setup`, `publish`            | no                |
| `cf r2 buckets list --name-contains`                           | `setup`, checks               | no                |
| `cf r2 buckets domains custom list`                            | `setup`                       | no                |
| `cf rulesets entrypoint get`                                   | `setup`                       | no                |
| `cf r2 objects list`                                           | `plan`, `publish`             | no                |
| `cf r2 buckets create`                                         | `setup` with `apply=true`     | yes               |
| `cf r2 buckets domains custom create`                          | `setup` with `apply=true`     | yes               |
| `cf rulesets entrypoint update` (only when none exist yet)     | `setup` with `apply=true`     | yes               |
| `cf rulesets rules create` (adds one rule; never replaces)     | `setup` with `apply=true`     | yes               |
| `cf r2 objects put`                                            | `publish` with `apply=true`   | yes               |
| `cf cache purge --force` (only URLs it just replaced)          | `publish` with `apply=true`   | yes               |

It never deletes anything. A rate-limited call (HTTP 429) is retried with
backoff; any other failure stops the run.

## Development

```bash
~/.swamp/deno/deno test -A extensions/models/video_showcase_test.ts
```

The tests drive `publish` end to end against a stand-in `cf`, including the
dry-run gate, a corrupt upload, and cache purging.
