# Deploy: Vercel frontend + AWS backend (Mumbai)

Chosen split (Raj's pick, 16 Dec 2026). Nothing here is deployed yet —
this file is the exact runbook. No secrets in git, ever.

## Architecture

```
Phone/laptop browser
  |-- https://zr9k.in        -> Vercel (static public/ only: HTML/CSS/JS)
  |-- https://api.zr9k.in    -> AWS Mumbai (Caddy HTTPS -> Node server.js)
  |     /api/*  login, history, upload, media, link-preview, GIF
  |     /ws     WebSocket (messages, typing, seen, call signaling)
  |-- WebRTC media peer-to-peer (calls), STUN built in, TURN optional
```

Why the browser talks **directly** to `api.zr9k.in` instead of proxying
through Vercel rewrites:

- Vercel rewrites do not reliably carry WebSocket upgrades — chat would break.
- Large video uploads (up to 100MB) through a Vercel proxy hit platform
  request-body limits; direct to AWS they just work.
- One less hop = lower latency. Vercel only serves the tiny static shell;
  every live byte goes browser <-> Mumbai.
- Auth still works cleanly: session cookie is scoped `Domain=.zr9k.in`,
  so it is sent to both `zr9k.in` and `api.zr9k.in` (same-site
  subdomains, `SameSite=Lax` is enough). Backend CORS additionally allows
  exactly `FRONTEND_ORIGIN=https://zr9k.in` with credentials, and the
  WebSocket upgrade checks `Origin` against the same list.

Frontend runtime config lives in `public/config.js`: on `zr9k.in` it
auto-points at `https://api.zr9k.in` / `wss://api.zr9k.in`; locally and
in all-on-AWS mode it stays same-origin. No build step, no Vercel env vars
needed for production.

Optional fallback (not recommended): Vercel rewrites proxying only `/api/*`
to the backend would make fetch same-origin, but uploads/WS would still
need the direct path, so it buys nothing and adds a hop. Skip it.

## Domain: zr9k.in (suggested, not purchased)

Short, unguessable, 4 characters. Alternatives from earlier list:
`zr9k.in`, `vx4p.chat`, `k7qm.io`, `jx2r.chat`. Real privacy is the
password login; the obscure name is just a bonus layer.

DNS records once the domain exists (at the registrar / Vercel DNS):

| Type | Name | Value | Notes |
|---|---|---|---|
| A | `@` | `76.76.21.21` | Vercel apex (confirm value Vercel shows when adding domain) |
| CNAME | `www` | `cname.vercel-dns.com` | Vercel shows exact target |
| A | `api` | `<AWS instance public IP>` | Mumbai instance; use Elastic/static IP so it never changes |

If a different domain is chosen, update: `public/config.js` hostname check,
backend `.env` (`FRONTEND_ORIGIN`, `COOKIE_DOMAIN`), Caddyfile, DNS.

## Step 1 — AWS backend (Mumbai, ap-south-1)

Raj must approve launching the instance first (spend, even if credits cover it).

1. Launch Lightsail (simplest, static IP included) or EC2 `t4g.small`/`t3.small`,
   Ubuntu, region **Mumbai (ap-south-1)**. Attach Elastic/static IP.
2. Security group / firewall: open **80, 443** (Caddy), **22 SSH from Raj's IP only**.
   Keep 8080 closed publicly. (TURN later: UDP 3478 + relay range.)
3. On the instance: install Node 22 + Caddy, clone this repo, then:

```bash
cp .env.example .env
# Raj fills .env himself (never in chat, never committed):
#   SESSION_SECRET   (random 32+ bytes, command in .env.example)
#   RAJ_PASSWORD_HASH / PRAKHAR_PASSWORD_HASH / MANYA_PASSWORD_HASH
#     node scripts/hash-password.js raj 'password-raj-chooses'   (etc.)
#   GIPHY_API_KEY    (free, developers.giphy.com -> Create App -> API)
#   COOKIE_SECURE=1
#   FRONTEND_ORIGIN=https://zr9k.in
#   COOKIE_DOMAIN=.zr9k.in
#   COOKIE_SAMESITE=Lax
node server.js   # keep alive with systemd or pm2 (below)
```

4. Caddyfile (automatic HTTPS for the API subdomain, WebSocket passes through):

```
api.zr9k.in {
    reverse_proxy localhost:8080
    request_body { max_size 110MB }
}
```

5. Keep it running with systemd (`Restart=always`, `WorkingDirectory` = repo,
   `ExecStart=/usr/bin/node server.js`) or `pm2 start server.js`.
6. Verify: `curl https://api.zr9k.in/healthz` -> `{"ok":true}`.
7. Back up `data/` (SQLite DB + `uploads/`) regularly — that is all history/media.

## Step 2 — Vercel frontend

Raj logs in himself (no credentials shared with Muse).

1. Push this repo to GitHub (private repo recommended).
2. Vercel dashboard -> **Add New Project** -> import the repo.
   `vercel.json` already sets `outputDirectory: public`, no framework,
   no build command, security/cache headers. No env vars needed.
3. Deploy, then **Settings -> Domains** -> add `zr9k.in` (+ `www`),
   create the DNS records Vercel shows (table above).
4. Wait for HTTPS cert, open `https://zr9k.in`, log in as Raj.
   It auto-talks to `api.zr9k.in` (see `public/config.js`).

CLI alternative on Raj's laptop: `npm i -g vercel && vercel --prod`
(first run asks Raj to log in).

## Step 3 — verify together

- Login as each user on phone + laptop; Raj sees Prakhar/Manya tabs,
  they see only Raj.
- Send text/photo/video/GIF/link; swipe-left timestamps; swipe-right reply.
- Voice + video call Raj<->Manya and Raj<->Prakhar (HTTPS = camera/mic OK).
- Add to Home Screen on phones (PWA) for app feel.

## Vercel preview URLs (*.vercel.app) — only if testing a preview

A preview origin is cross-site, so additionally:
- `public/config.js`: set `apiBase: 'https://api.zr9k.in'`,
  `wsBase: 'wss://api.zr9k.in'` for that preview deploy.
- Backend `.env`: add the preview origin to `FRONTEND_ORIGIN`
  (comma-separated) and set `COOKIE_SAMESITE=None` + `COOKIE_SECURE=1`
  (Secure is forced with None). Revert after testing; production
  `zr9k.in` should stay `SameSite=Lax` + `COOKIE_DOMAIN=.zr9k.in`.

## Env vars (backend .env)

| Var | Production value |
|---|---|
| `SESSION_SECRET` | random, Raj-generated, required |
| `RAJ/PRAKHAR/MANYA_PASSWORD_HASH` | `scrypt:...` from `scripts/hash-password.js` |
| `GIPHY_API_KEY` | free key, enables GIF picker |
| `COOKIE_SECURE` | `1` |
| `FRONTEND_ORIGIN` | `https://zr9k.in` |
| `COOKIE_DOMAIN` | `.zr9k.in` |
| `COOKIE_SAMESITE` | `Lax` (None only for vercel.app preview) |
| `PORT` / `HOST` | `8080` / `0.0.0.0` (Caddy fronts it) |
| `DB_PATH` / `UPLOAD_DIR` | default `./data/chat.db`, `./data/uploads` |
| `TURN_URL/USERNAME/CREDENTIAL` | optional, if calls fail on strict NATs |

## What Raj must do (nothing else can be done for him)

1. Approve AWS instance launch in Mumbai (spend/credits decision).
2. Buy `zr9k.in` (or pick another short name) if he wants the custom domain;
   without it, Vercel URL + AWS IP still work but cookie/WS config changes.
3. Set the three passwords + `SESSION_SECRET` + `GIPHY_API_KEY` in backend
   `.env` himself — never paste them in chat.
4. Log in to Vercel himself and import the repo / run `vercel --prod`.
5. Create DNS records (or point nameservers) as above.

## Honest limits of this split

- Vercel serves only the static shell; if AWS instance is down, chat is down
  (frontend loads, login/messages fail). Single small instance, no HA — fine for 3 people.
- No E2E encryption for messages/media in v1 (TLS in transit; server disk
  readable). Calls are WebRTC-encrypted peer-to-peer.
- Push notifications: implemented. Set `VAPID_PUBLIC_KEY`,
  `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` in the AWS `.env`
  (`node scripts/gen-vapid.js`), restart the backend, deploy the frontend,
  then each person opens the Home Screen app (iOS 16.4+) and taps Enable
  in the notifications banner. Subscriptions live in the SQLite
  `push_subscriptions` table; dead ones (404/410) are pruned.
- Restrictive NATs may need TURN (coturn on same instance) for calls.
