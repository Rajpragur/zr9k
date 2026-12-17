# Raj Chat — private texting + calls for Raj, Prakhar, Manya

Ultra-low-latency WebSocket chat for exactly 3 people. Raj sees **Prakhar** and **Manya**; Prakhar and Manya each see only **Raj** (no Prakhar↔Manya chat, media, or calls — enforced server-side).

## Features

- **Text** — optimistic UI, typing indicator, seen receipts, presence, unread badges, auto-reconnect. **Offline outbox**: pending text/GIF sends persist in localStorage, retry with the same `clientId` (8s→60s backoff) until acked, survive reload; server dedupes on `(sender, client_id)` unique index so a lost ack never double-delivers or re-pushes. Sync-on-reconnect reloads active history. Media uploads are idempotent server-side too (duplicate file dropped). E2E design (not yet built): [E2E_DESIGN.md](E2E_DESIGN.md).
- **Photos & videos** — attach button, paste, or drag-drop. Photos/GIFs ≤15MB (jpg/png/webp/gif/heic), videos ≤100MB (mp4/webm/mov). Upload progress bar, instant placeholder, inline rendering, tap photo for fullscreen, video range-streaming (seek works). Files stored in `data/uploads/`, served **only** to the two people in that conversation.
- **GIFs (Discord-style)** — GIF button opens picker: trending + search via GIPHY, tap to send. Needs free `GIPHY_API_KEY` (below). Without a key the picker shows a setup message; pasting/dropping GIF files and sending GIF links still works and animates inline.
- **Link embeds** — paste a link, get a rich preview card (title, description, image, domain). YouTube links embed an inline player. Instagram/X and everything else get a preview card + open link. Previews fetched server-side with SSRF protection (private IPs/localhost/metadata endpoints blocked, redirects re-validated, 5s timeout, 512KB cap, 1h cache). All rendered text is escaped — no HTML injection.
- **Voice & video calls** — WebRTC peer-to-peer 1:1 (Raj↔Prakhar, Raj↔Manya), signaling over the existing WebSocket. Incoming call accept/decline, mute, camera toggle, speaker switch, end call, duration timer. Google STUN built in; restrictive NATs need TURN (below). **Calls require HTTPS** (browser camera/mic rule) — works on deployed site, not plain-HTTP LAN.
- **Replies, Instagram-style** — swipe right on a message (phone), or hover ↩ / double-click (laptop). Composer shows a small dim quoted preview with cancel ✕ and the keyboard opens. The sent reply sits in the same message flow with a dim transparent quoted block directly above it (thumbnail for photo/video/GIF, 🔗 for links); tap the quote to jump to the original (brief highlight). Sending a reply does **not** scroll you to the bottom — you stay at the level of the message you replied to, unless you were already at the bottom. `reply_to` is stored server-side and validated against the conversation, so quotes never leak across tabs.
- **Timestamps, iMessage-style** — hidden by default; swipe/drag the conversation left to reveal the right-hand time column (springs back on release). Tap/click, press-and-hold and hover do not reveal timestamps. Date separators between days.
- **Clean responsive UI** — desktop two-pane (conversation list + chat), mobile single-pane with back navigation, dark mode, iMessage-style bubbles. PWA: Add to Home Screen, full-screen like an app. Composer is a `contenteditable` div (not a textarea/form control) so iOS does not attach its form-assistant accessory bar (up/down/check) above the keyboard; plain-text paste, auto-grow to 120px, Enter sends on desktop / newline on phone.
- **Auth** — per-user password, scrypt-hashed, HMAC session cookie (30 days). Each user changes their own password in-app (sidebar → Change password; current password required, 8+ chars, rate-limited); the new hash lives in SQLite (`credentials` table) and changing it revokes that user's other sessions/devices. `.env` `*_PASSWORD_HASH` values are first-boot seeds only — once a DB row exists it wins, so a stale `.env` never resurrects an old password. Zero dependencies, single Node ≥22 server, SQLite history.

## Run locally / on Raj's laptop

```bash
git clone <your-repo-url> raj-chat-websocket   # or copy this folder
cd raj-chat-websocket
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # paste as SESSION_SECRET
node scripts/hash-password.js raj 'password-raj-chooses'        # paste each line into .env
node scripts/hash-password.js prakhar 'password-prakhar-chooses'
node scripts/hash-password.js manya 'password-manya-chooses'
node server.js          # http://localhost:8080
```

Tests (throwaway passwords, temp DB): `node test/test.js` — covers auth, isolation, media upload/serve permissions, SSRF blocking, call signaling, GIF no-key fallback.

## GIPHY API key (free, 2 minutes)

1. Go to https://developers.giphy.com → sign up → **Create an App** → choose **API** (not SDK).
2. Copy the API key.
3. Add to `.env`: `GIPHY_API_KEY=your-key-here` and restart server.

Free tier is rate-limited (fine for 3 people). Never commit the key — `.env` is gitignored.

## Calls & TURN

STUN (Google public) handles most home Wi-Fi. If calls connect on Wi-Fi but fail on mobile data / hostel / office networks, that's symmetric NAT — you need a TURN relay:

- Self-host **coturn** on the same AWS instance (open UDP 3478 + relay range), or use a TURN provider.
- Set in `.env`: `TURN_URL=turn:chat.yourdomain.com:3478`, `TURN_USERNAME=...`, `TURN_CREDENTIAL=...`, restart.

Media itself is peer-to-peer encrypted by WebRTC (DTLS-SRTP); TURN only relays encrypted packets.

## Deploy: Vercel frontend + AWS backend (chosen split)

Full runbook: **[DEPLOY.md](DEPLOY.md)**. Summary: Vercel serves only the
static `public/` shell at `zr9k.in` (`vercel.json`, no build step);
browser talks directly to `api.zr9k.in` on AWS Mumbai for API, WebSocket
and uploads (Vercel rewrites can't carry WebSocket upgrades or 100MB video
uploads, and direct = lower latency). Session cookie `Domain=.zr9k.in`
covers both subdomains; backend CORS + WS Origin check allow exactly
`FRONTEND_ORIGIN`. Frontend auto-config in `public/config.js`.

## Deploy alternative: all on AWS Mumbai (EC2 or Lightsail, `ap-south-1`) + Caddy HTTPS

Mumbai region = lowest latency in India (~30–80ms phone-to-phone). Tiny instance is enough (chat is light; video files are the only disk use).

```bash
# on the instance (Ubuntu), Node 22 + Caddy installed, domain DNS -> instance IP
git clone <your-repo-url> raj-chat && cd raj-chat
cp .env.example .env   # fill SESSION_SECRET, password hashes, GIPHY_API_KEY, COOKIE_SECURE=1
node server.js         # or systemd/pm2 to keep it running
```

Caddyfile (automatic HTTPS, WebSocket passes through):

```
chat.yourdomain.com {
    reverse_proxy localhost:8080
    request_body { max_size 110MB }
}
```

Security group: open 80/443 (Caddy), 22 for SSH (your IP only). Keep 8080 closed publicly — only Caddy talks to it. Back up `data/` (SQLite DB + `uploads/`) — that's the entire history and media.

Other hosts work too (Fly.io Mumbai `bom`, Railway/Render with a volume) — anywhere with HTTPS + persistent disk. Free tiers that sleep are bad for chat.

## Env vars

| Var | Meaning |
|---|---|
| `PORT` / `HOST` | Listen address (default `8080` / `0.0.0.0`) |
| `DB_PATH` / `UPLOAD_DIR` | SQLite file / uploads folder (default `./data/chat.db`, `./data/uploads`) |
| `SESSION_SECRET` | Long random string, required |
| `COOKIE_SECURE` | `1` behind HTTPS in production |
| `FRONTEND_ORIGIN` | Split deploy: exact frontend origin(s) for CORS + WS Origin check, e.g. `https://zr9k.in` |
| `COOKIE_DOMAIN` | Split deploy: `.zr9k.in` so cookie covers frontend + api subdomains |
| `COOKIE_SAMESITE` | `Lax` default; `None` only for cross-site `*.vercel.app` preview (forces Secure) |
| `RAJ_PASSWORD_HASH` etc. | `scrypt:salt:hash` from `scripts/hash-password.js` |
| `GIPHY_API_KEY` | Optional, enables GIF search/trending |
| `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | Optional TURN relay for calls |
| `MAX_IMAGE_MB` / `MAX_VIDEO_MB` | Media limits (default 15 / 100) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push notifications; generate with `node scripts/gen-vapid.js` |

## Honest limits

- No end-to-end encryption for messages/media in v1 (TLS in transit; server disk can read DB/uploads). Calls are WebRTC-encrypted peer-to-peer.
- Web push notifications: implemented zero-dependency (`push.js`, VAPID + RFC 8291). Server pushes on message/call when the recipient is not reachable (client reports hidden immediately on backgrounding; stale >3.5s also counts offline; SW suppresses the banner if the app is visible). Unique notification tag + Topic per message/call with renotify, so every message banners instead of silently replacing the previous one. iPhone needs Home Screen install (iOS 16.4+) + tap Enable in the banner. Tapping a notification opens that chat; a call notification opens the app but the call itself only rings live if the caller is still calling when it opens.
- Instagram/X embeds are preview cards, not inline players (their embed scripts are blocked for privacy/safety; YouTube uses privacy-enhanced nocookie embed).
- HEIC photos upload fine but some browsers can't display them inline (iPhone Safari can).

- Long-press (or right-click) a message: Pin/Unpin or Delete (own messages, for everyone). Pinned messages show in a banner under the header; tap it to jump, ✕ to unpin. The composer/keyboard does not move when the menu opens or closes.
