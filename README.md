# Site Studio for Hermes

A Hermes Desktop page for building and running small-business websites: a live preview of the site with a design
agent beside it, plus the checks, publishing and Google tools a site needs after it goes live.

- **Live preview + design agent.** Pick an element on the page (or several), say what to change, and Claude Code
  (the lead designer), Codex (second opinion) or your own local model edits the site. Each edit can be stepped
  through, rerolled with a correction, or undone. Review runs the other agent over the change; Commit is your press.
- **New site** from the [site starter](https://github.com/sneakyhipp0/hermes-site-starter): a short wizard (business,
  trade, services, areas, look, logo and photos) builds a Next.js site, with the agent drafting wording only from the
  facts you gave. **Remix design** tries ready-made looks; **design from other websites** measures a site you like;
  **Rebuild to match** has the agent rebuild a layout on a copy you compare before keeping.
- **Owner questions**: facts only the business owner knows (license numbers, years in business) are marked and
  asked, never invented.
- **Publishing**: connect a site to GitHub and Vercel, publish a private preview, then go live; roll back if needed.
  A WordPress site on your own server can be edited over SSH, with backups before every change.
- **Site Health**: is the site up, secure, fast, linked and indexed; every fixable problem gets a fix button that
  fills the editor with the request (and "Fix all"). An optional daily check runs it for every published site.
- **Google**: Search Console suggestions, your Google Business Profile compared with the site (name, phone, hours),
  reviews with drafted replies, profile numbers, and a helper that asks a client for access to their profile.
- **Next for this site**: one card that says what to do next, so the whole routine is a few presses.

Nothing goes live, posts to Google or sends email without your press.

## Requirements

- Hermes Agent **1.0.3 or newer** with Hermes Desktop, on **Windows** (macOS and Linux are not supported yet: secrets
  are stored with Windows' own encryption and a few setup scripts are PowerShell).
- Node.js 22+ and Git.
- Claude Code, signed in (the lead designer). Optional: the Codex CLI; OpenCode plus an OpenAI-compatible model
  server for the local agent.
- For publishing: GitHub CLI (`gh auth login`) and the Vercel CLI (`vercel login`).

## Install

```
hermes plugins install sneakyhipp0/hermes-site-studio --enable
```

Install it in the **default** profile: Site Studio runs there (opening it from another profile's chat offers to
switch). Restart Hermes, then open **Site Studio** in Desktop's sidebar.

The first screen checks this PC and offers the two setup steps Site Studio can do itself: **Install browser tools**
(`npm install` in its tools folder) and **Get the site starter** (downloads it). Then press **Make a new site** or
**Add a site you already have**.

## Settings

Desktop → **Plugins** → Site Studio → Settings (or `hermes plugins config site-studio`):

| Setting | What it does |
|---|---|
| `claude_model` | Claude Code's model (default `opus`). |
| `codex_model` | Codex's model (default: Codex's own). |
| `local_model_url`, `local_model_name`, `local_model_label` | An OpenAI-compatible model server for the third agent (bulk fixes, through OpenCode) and what to call it. Empty: off. |
| `subscription_only` | Remove provider API keys from the agents' environment, so they only use your subscription logins. Off by default. |
| `browser` | Browser for previews, checks and screenshots: `msedge` (default), `chrome` or `chromium`. |
| `sites_folder`, `starter_folder`, `starter_repo` | Where new sites go, where the site starter lives, and where to download it from. |

## Google setup (optional)

Search Console and Business Profile use your own Google Cloud project, so everything stays under your account:
the Business Profile panel walks you through it once (switch on the APIs, a sign-in screen, a Desktop client, then
`tools\set-google-client.ps1`). Search Console uses a service account key stored with `tools\set-google-robot.ps1`.
Keys and sign-ins are kept encrypted for your Windows account under `<Hermes home>\site-studio\secrets` and are
never shown or logged.

## Daily Site Health (optional)

`tools/site_health_daily.py` checks every published site and prints what changed. To run it every morning, copy it
to `<Hermes home>\scripts\` and add a Hermes scheduled job named `[site-studio] Daily site health` that runs it (an
agent can then be woken only when something changed). Site Health shows the job's state once it exists.

## WordPress sites over SSH

A project of type `wp-remote` in `<Hermes home>\site-studio\projects.json` edits a WordPress site on your server
over SSH: staging and live document roots, backups in `/root/site-studio-backups` before every publish, and an
optional `"purgeFunction"` in its `live` settings (a PHP function that purges your CDN cache after publishing).

## Development

```
cd tools && npm install && node --test dnsplan.test.mjs dnsrecord.test.mjs oldsite.test.mjs reference.test.mjs
```

The backend is `dashboard/plugin_api.py` (FastAPI routes Hermes mounts at `/api/plugins/site-studio/`); the page is
`desktop/plugin.js`; `tools/` holds the Node helpers (preview proxy, element picker, screenshots, rendered checks,
recordings, the sandboxed browser that measures reference sites).

## Updates

`hermes plugins update site-studio` moves to the latest published version. To stay on a version you have checked,
install an exact commit instead: `hermes plugins install sneakyhipp0/hermes-site-studio --ref <40-character commit sha>` (every
release is tagged; the tags page lists each one's commit).

## License

MIT. See [LICENSE](LICENSE).
