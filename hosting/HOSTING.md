# Hosting the ATS Resume Builder for free

The app is a static website plus one tiny "relay" function that adds your
Groq, Gemini and/or Claude keys on the server. Visitors open a link, upload a CV, paste a posting
and download the PDF. They never see or need an API key. Every platform
below is free with no card, and Groq itself is free, so the running cost
is zero.

| | Vercel (recommended) | Cloudflare Pages | Netlify |
|---|---|---|---|
| Free allowance | 100 GB and 1,000,000 relay calls a month | Unlimited page views, 100,000 relay calls a day | 100 GB a month, 125,000 relay calls a month |
| Longest a rewrite may take | 300 s | CPU-time limited | 10 s (26 s background) |
| Upload method | Connect a GitHub repo | Connect a GitHub repo (or the Wrangler CLI) | Drag and drop a folder in the browser |
| Address you get | `your-name.vercel.app` | `your-name.pages.dev` | `your-name.netlify.app` |
| Custom domain | Free | Free | Free |
| Over the limit | Project pauses; never billed | Calls rejected | Calls rejected |

Vercel is the pick when a Claude key is in play: Claude streams its answer
and can think for a while, and Vercel allows a function 300 seconds, so a
slow rewrite still lands. Its free tier is for personal, non-commercial
projects.

Groq's free key allows roughly 1,000 rewrites a day, which is the real
ceiling; a Gemini key next to it takes over whenever Groq is busy. Both
hosts sit far above those numbers.

## Which route hides the key?

| Route | Key visible to visitors? | Who pays quota |
|---|---|---|
| Vercel, Cloudflare Pages or Netlify (relay) | No. The key stays in the host's secret store; the app shows no key settings at all. | You (shared free quota; a Claude key is billed per rewrite) |
| GitHub Pages | The app asks each visitor for their own free key. | Each visitor |
| Desktop exe built with "Build with my key.bat" | No. The key is inside the exe; no settings shown. | You |

## 1. Build the site folder

From the project folder:

```bash
powershell -ExecutionPolicy Bypass -File hosting\build-site.ps1 -Target netlify
```

or `-Target vercel` / `-Target cloudflare`. This creates
`build\site-<target>` and a `.zip` of it. The folder contains no key.

Connecting the GitHub repo (sections 2a and 2c) skips this step entirely:
the host runs the build itself.

## 2a. Vercel connected to the GitHub repo (recommended)

Everything Vercel needs is already in the repository: `vercel.json` at the
root sets the build, and `api/relay.js` is the key-holding relay. Every
push to `main` rebuilds and redeploys, and the keys live only in Vercel's
environment-variable store.

1. Sign up at vercel.com (free, no card) and authorize GitHub.
2. **Add New → Project → Import** the `ats-resume-builder` repository.
   Leave every build setting alone: `vercel.json` already sets the framework
   to none, the build command to `bash hosting/build-site.sh vercel` and the
   output directory to `build/site-vercel`. Click **Deploy**.
3. In the project: **Settings → Environment Variables → Add**.
   Name `GROQ_API_KEY`, value = your Groq key (console.groq.com → API Keys),
   applied to Production, Preview and Development. Save.
   Optionally add `GEMINI_API_KEY` (aistudio.google.com → Get API key) as the
   free backup, and `ANTHROPIC_API_KEY` for paid Claude (billed per rewrite,
   so add it only on purpose).
4. **Deployments → (latest) → ⋯ → Redeploy**, so the relay picks up the keys.
5. Open the `*.vercel.app` address. There must be no key card and no AI
   settings entry in the menu, and `/api/health` must show
   `"keys":{"groq":true,...}`.

Optional: **Settings → Domains** attaches your own domain for free.

A note on how the relay is wired, in case you change it: Vercel only finds
functions in an `api/` folder at the repository root, so `api/relay.js`
lives there rather than under `hosting/`. `vercel.json` rewrites `/api/*`
to it and passes the rest of the path as `?path=`; the function reads the
path from that parameter, falling back to the pathname, so it works either
way.

## 2b. Netlify (fastest, no git needed)

1. Sign up at netlify.com (free).
2. Open **app.netlify.com/drop** and drag the `build\site-netlify` folder onto the page.
   The site is live in about a minute at a random `*.netlify.app` address.
3. In the site: **Site configuration → Environment variables → Add a variable**.
   Key `GROQ_API_KEY`, value = your Groq key (from console.groq.com → API Keys). Save.
   Optionally add `GEMINI_API_KEY` too (from aistudio.google.com → Get API key) as the backup,
   and `ANTHROPIC_API_KEY` for paid Claude (billed per rewrite, so add it only on purpose).
4. **Deploys → Trigger deploy → Deploy site**, so the function picks up the key.
5. Optional: **Site configuration → Site details → Change site name** for a nicer address.

Updating later: run the build script again and drag the new folder onto
**Deploys** in the same site.

## 2c. Cloudflare Pages connected to the GitHub repo (keys hidden, updates automatic)

The project repository already contains everything Cloudflare needs. Once
connected, every push to `main` rebuilds and redeploys the site, and the
keys live only in Cloudflare's secret store.

1. Sign up at cloudflare.com (free, no card).
2. **Workers & Pages → Create → Pages → Connect to Git** → authorize GitHub → pick
   the `ats-resume-builder` repository.
3. Build settings:
   - Framework preset: **None**
   - Build command: `bash hosting/build-site.sh cloudflare`
   - Build output directory: `build/site-cloudflare`
   Click **Save and Deploy**. The first deploy takes about a minute.
4. In the Pages project: **Settings → Variables and Secrets → Add**.
   Type **Secret**, name `GROQ_API_KEY`, value = your Groq key. Save.
   Add a second secret `GEMINI_API_KEY` for the backup provider if you have one, and
   `ANTHROPIC_API_KEY` for paid Claude (billed per rewrite, so add it only on purpose).
5. **Deployments → (latest) → Retry deployment**, so the secrets are applied.
6. Open the `*.pages.dev` address. There must be no key card and no AI settings
   entry; `/api/health` must show `"keys":{"groq":true,...}`.

Optional: **Custom domains** lets you attach your own domain for free.

### Netlify connected to the repo

The same works on Netlify: **Add new site → Import an existing project →
GitHub → the repo**. The `netlify.toml` at the repository root already sets
the build command, publish folder and functions folder, so just click
**Deploy**, then add `GROQ_API_KEY` / `GEMINI_API_KEY` under **Site
configuration → Environment variables** and trigger a redeploy.

## 2d. GitHub Pages (automatic, but visitors must use their own key)

GitHub Pages cannot run the relay, so this route asks each visitor for
their own free Groq or Gemini key (the app shows the "Add a free AI key"
card). In exchange it is fully automatic: the workflow in
`.github/workflows/build.yml` builds, tests and publishes on every push.

1. Create a repository on github.com and push this project to its `main` branch.
2. Repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. Push (or re-run the workflow under **Actions**). The site appears at
   `https://<your-username>.github.io/<repo>/` after a minute or two.

The same workflow also keeps the Cloudflare and Netlify folders and the
Windows installer as downloadable artifacts on every run (Actions → the
run → Artifacts).

## 3. Check it

Open the site address. There should be no "Add a Groq API key" card and no
AI settings entry in the menu. Upload a CV, paste a posting: the rewrite
runs through the relay. `https://your-site/api/health` should show
`{"ok":true,"relay":"ai","keys":{"groq":true,"gemini":false,"claude":false}}`.
If a key shows false, the variable was not saved or the site was not
redeployed after adding it; the site then says "AI rewriting is off right
now" and keeps working without the rewrite. A relay build never asks a
visitor for a key, so a missing key shows up here, not as a key card.

## Notes

- **Quota.** Everyone who uses the site shares your Groq and Gemini quotas, and
  anything you add a Claude key for is billed to you per rewrite. The relay
  guards both:
  - a POST must carry this site's own Origin, so other websites and plain
    scripts (curl, Python) are refused;
  - each visitor (by IP) gets an hourly allowance, and the whole site a
    ceiling: Claude 16 calls per visitor and 150 in total an hour, Groq and
    Gemini 60 and 1,500. One rewrite can take a few calls when a model is
    busy. Change them with `RELAY_CLAUDE_PER_IP`, `RELAY_CLAUDE_PER_HOUR`,
    `RELAY_GROQ_PER_IP`, `RELAY_GROQ_PER_HOUR`, `RELAY_GEMINI_PER_IP` and
    `RELAY_GEMINI_PER_HOUR`;
  - a request must look like the app's own: a Claude model from
    `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` (override
    with `RELAY_CLAUDE_MODELS`, comma separated), at most 32,000 output
    tokens (`RELAY_MAX_TOKENS`), no tools, and a capped request size.

  The counts live in memory per server instance, so treat them as a brake,
  not a hard cap. If the site is reached through another domain that the
  relay does not see as its own, list it in `RELAY_ALLOWED_ORIGINS`.
- **Bill safety.** Vercel's free tier pauses the project when an allowance
  runs out rather than charging for the overage, so the hosting itself
  cannot produce a surprise bill. An `ANTHROPIC_API_KEY` is different: that
  is billed by Anthropic per rewrite, with no cap from the host. Set a
  monthly spend limit in the Anthropic console as the real ceiling.
- **No key, no key card.** Any folder built for a relay host
  (`cloudflare`, `netlify`, `vercel`) hides every API-key control for good.
  If the relay is unreachable or holds no key, the app says "AI rewriting is
  off right now" and falls back to reordering and rewording the resume -
  it never asks the visitor for a key. Only the `github` target, which has
  no relay at all, still offers the key card.
- **Privacy.** Resumes are processed in the visitor's browser and sent only
  to the AI provider for the rewrite. Nothing is stored on the host.
- **Updates.** The service worker caches the app for offline use; after a
  redeploy, visitors get the new version on their next reload.
