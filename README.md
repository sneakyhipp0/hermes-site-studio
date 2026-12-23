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
- **Site Health**: is the site up, secure, fast (including Google's PageSpeed phone score, with an optional key), linked and indexed; every fixable problem gets a fix button that
  fills the editor with the request (and "Fix all"). An optional daily check runs it for every published site.
- **Google**: Search Console suggestions, your Google Business Profile compared with the site (name, phone, hours),
  reviews with drafted replies, profile numbers, and a helper that asks a client for access to their profile.
- **Next for this site**: one card that says what to do next, so the whole routine is a few presses.
- **Manage site** (the gear next to the site list): rename a site, or remove it from Studio's list without deleting
  anything; adding the same folder again brings back its history and connections.
- **Telegram approvals** (through Hermes' Telegram connection): fixes the daily site doctor prepared, drafted replies
  to new Google reviews, Google posts for a site's specials, seasonal blog posts and social posts each arrive as a
  card with Publish / Approve, Edit (reply to the card with a change) and Skip.
- **Visitors and calls**: Vercel Web Analytics (no cookies) week by week, with contact forms sent and phone taps,
  beside Google clicks; on the 1st a one-page client report is written and sent to you to read. Setup is in the panel:
  one press switches Web Analytics on for the site's Vercel project, one press publishes the counting code.
- **Social posting**: Facebook, Instagram and the Google Business Profile. Next month's posts are drafted in the first
  week of the month in a rotating mix, with branded pictures or the site's own photos; only posts you approve go out,
  at their time. Optional trend suggestions expire after 48 hours. A guided Meta setup connects the accounts.
- **Brand name search**: a name's spellings on Gmail, YouTube, Facebook, Instagram, TikTok and six more networks,
  and its domains with prices, in one go (networks that hide profiles from tools get a Look button and your Free or
  Taken). Buy the domain (your press, exact price), then a **Quick fill kit** walks through each sign-up with the
  username, display name, bios sized for each network, the Gmail address and a profile picture ready to copy.
- **Up-checks**: every published site's home and contact pages are checked hourly, and its contact form's email login
  daily (without sending anything).

Nothing goes live, posts to Google or social media, buys anything or sends email without your press.

![The site editor: pick an element, say what to change](docs/screenshots/site-editor.png)

| Site Health | Google Business Profile |
|---|---|
| ![Site Health](docs/screenshots/site-health.png) | ![Business Profile compared with the site](docs/screenshots/business-profile.png) |

![Next for this site](docs/screenshots/next-card.png)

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
| `agent_api_keys` | Let Claude Code use Hermes' `ANTHROPIC_*` keys and Codex its `OPENAI_*` / `CODEX_API_KEY` (this can cost money). Off by default: they use only their own sign-in. |
| `browser` | Browser for previews, checks and screenshots: `msedge` (default), `chrome` or `chromium`. |
| `sites_folder`, `starter_folder`, `starter_repo` | Where new sites go, where the site starter lives, and where to download it from. |
| `studio_name` | Your studio's name: client reports say they come from it. Empty leaves it out. |
| `telegram_google`, `telegram_reports`, `blog_posts_per_month`, `social_trends` | Switch the Telegram review cards, monthly reports, blog drafts and trend suggestions on or off. |

## Google setup (optional)

Business Profile, Search Console and the client-access email use **your own** Google Cloud project, so everything
stays under your account, and **Hermes keeps the sign-in** (Site Studio never sees a token):

1. Make a Google Cloud project, switch on the APIs Site Studio uses, and create a "Desktop app" OAuth client. The
   Business Profile panel walks you through it, with a button for each API.
2. Put the client's ID and secret in Desktop → Plugins → Site Studio → Settings (they are stored with your other
   Hermes keys).
3. Sign in once in a terminal: `hermes auth add site-studio:google` (Business Profile and Search Console). To let
   Studio email a client asking for access to their profile, also `hermes auth add site-studio:gmail`.

`hermes auth logout site-studio:google` removes the sign-in; uninstalling the plugin removes it too.

## Facebook and Instagram setup (optional)

Open a site's **Social** panel. Its Meta setup walks you through what Meta requires a person for (making a Meta app
and, to post for clients, business verification and App Review), with a link to each page and a Copy button for each
value. Studio checks the App ID and secret with Meta, runs the login when you press **Connect Facebook**, and saves
the token with your other Hermes keys (`SITE_STUDIO_META_*`). If Meta will not send the login back to your PC, a paste
mode asks for the address the login ended on instead.

## Daily Site Health (optional)

`tools/site_health_daily.py` checks every published site and prints what changed. To run it every morning, copy it
to `<Hermes home>\scripts\` and add a Hermes scheduled job named `[site-studio] Daily site health` that runs it (an
agent can then be woken only when something changed). Site Health shows the job's state once it exists.

For the hourly up-check, add a second job, `[site-studio] Hourly up-check`, that runs `tools/site_uptime.py` every hour
with no agent. Telegram cards (fixes, reviews, reports, blog and social posts) go to the Telegram chat the daily job
delivers to, so give that job a `telegram:<chat id>` delivery target.

## WordPress sites over SSH

A project of type `wp-remote` in `<Hermes home>\site-studio\projects.json` edits a WordPress site on your server
over SSH: staging and live document roots, backups in `/root/site-studio-backups` before every publish, and an
optional `"purgeFunction"` in its `live` settings (a PHP function that purges your CDN cache after publishing).

## What Site Studio does on your PC and online

So you know before installing:

- **Programs it runs on your PC:** `node` and `npm` (the site's dev server, builds and Site Studio's own browser
  tools), `git`, and, when you press their buttons, `gh` (GitHub), `vercel`, `ssh` (WordPress sites on your
  server) and the agents' CLIs. They get a short list of environment variables (paths, language, proxy), never Hermes'
  keys; `gh`, `vercel`, `git` and `ssh` use your own logins.
- **What the agents may do:** they start in the site's folder and are told to stay there.
  - *Claude Code* reads, edits, writes and searches files, and on Next.js sites may run one command, `npm run typecheck`.
    That script belongs to the site, whose files Claude can edit, so treat it as able to run code on your PC. When
    reviewing it can only read and run `git diff`, `git status` and `git show`; while rebuilding a site it has no shell.
  - *Codex can run commands*, inside Codex's own sandbox (it may write in the site's folder; reviews are read-only).
  - *OpenCode* (your local model) edits files and may run `npm run typecheck` and `npm run build`.
- **Long-running processes:** a dev server and a small preview proxy per open site, on `127.0.0.1`; they stop when
  you stop the preview or close Hermes. In the Hermes gateway, two background threads send the Telegram cards and post
  approved social posts at their time. During a Meta login, a one-time listener waits on `localhost:53682` (10 minutes
  at most).
- **Network:** the sites you work on and their live addresses (checks read public pages one at a time and never
  open `.php` addresses); Google (Business Profile, Search Console, Site Verification, Places, PageSpeed Insights when a key is set, Gmail when you press Send);
  GitHub and Vercel (when you connect or publish; Vercel also for visitor numbers, domain prices and, on your press,
  buying a domain); Meta's Graph API (when Facebook or Instagram are connected); Google Trends' public trending feed
  (trend suggestions); public profile pages on YouTube, TikTok, Pinterest, Bluesky and GitHub (the brand name search);
  Telegram, through Hermes' own Telegram connection; Cloudflare (when you move DNS); Resend (when you set up a contact
  form); the reference websites you ask it to measure; your own model server if you set one up.
- **Stored credentials:** none of its own. Your Google sign-in is held by Hermes (`hermes auth`); the Google client,
  Places key, Cloudflare token and the Meta app and token are Hermes secrets (set in Desktop → Plugins, or saved by
  the Meta setup into the same place). Domain registrant details you ask it to remember stay in
  `<Hermes home>\site-studio\brand\`. GitHub, Vercel and the agents use
  their own CLIs' logins, which Site Studio never reads.
- **Files it writes:** inside each site's folder (edits you ask for, previews, `.studio` data) and in
  `<Hermes home>\site-studio\` (project list, history, screenshots). Commits, publishing, going live, DNS changes,
  posting replies or posts on Google, social posts, buying a domain and sending email happen only when you press
  their button (or approve the post on Telegram).
- **No telemetry.** Nothing is sent anywhere except the calls above.

## Development

```
cd tools && npm install && node --test dnsplan.test.mjs dnsrecord.test.mjs oldsite.test.mjs reference.test.mjs proxy.test.mjs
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
