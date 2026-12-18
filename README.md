# zr9k

A private messenger for three users, built for low-latency 1:1 conversations. Live at [zr9k.in](https://zr9k.in).

One hub user has a separate conversation with each of the other two users. Those two users cannot see, message, or call each other. The server enforces this separation for messages, media, calls, replies, and pins.

Private means access-controlled, not end-to-end encrypted: messages and media are TLS-protected in transit but readable on the server (see [Security model and limits](#security-model-and-limits)).

| Aspect | Detail |
| --- | --- |
| Users | Exactly 3 |
| Runtime | Node.js 22 or later; zero dependencies |
| Frontend | ~107 KB, no build step |
| Message acknowledgment | ~40 ms median, measured on a phone in India against the Mumbai backend |
| Upload limits | 15 MB for photos/GIFs; 100 MB for video by default |
| Tests | 204 checks |

## Architecture

```mermaid
flowchart LR
    H["Hub user · phone/browser"]
    P["One authorized peer · phone/browser"]
    V["Vercel · zr9k.in<br/>Static public/"]
    N["AWS Mumbai · api.zr9k.in<br/>Node.js · HTTP + WebSocket"]
    D[("SQLite")]
    U[("Uploads")]
    W["Web Push service"]

    V -->|PWA assets| H
    V -->|PWA assets| P
    H <-->|Direct HTTPS / WSS| N
    P <-->|Direct HTTPS / WSS| N
    H <-->|WebRTC P2P, TURN relay if needed| P
    N --- D
    N --- U
    N -->|Web Push| W
    W --> H
    W --> P
```

The diagram shows one authorized pair. The hub has a separate conversation with the other user. Call signaling goes through the backend over WebSocket.

## Features

### Messaging

- Text and GIFs, presence, typing indicators, seen receipts, and unread badges.
- Swipe or hover to reply; jump from a quote to the original. The server validates `reply_to` within the conversation.
- Pin messages or delete your own. Swipe left for timestamps; date separators mark the timeline.

### Media and links

- Photos and GIFs up to **15 MB**, videos up to **100 MB** by default. Paste or drag and drop, track upload progress, and open media fullscreen. Video supports range streaming.
- Optional GIPHY picker via `GIPHY_API_KEY`, with a no-key fallback. Get a key from [developers.giphy.com](https://developers.giphy.com/).
- Server-side link previews block private IPs, localhost, and metadata endpoints, and revalidate redirects. Fetches have a **5-second timeout**, a **512 KB cap**, and a **1-hour cache**.
- YouTube uses a `youtube-nocookie` embed; other sites get a preview card only.
- HEIC photos upload fine but may not display inline in some browsers (iPhone Safari can).

### Calls and notifications

- 1:1 WebRTC voice and video with DTLS-SRTP encryption. Google STUN is built in; calling requires HTTPS.
- TURN is only needed when restrictive or symmetric NAT prevents a direct connection. Calls can fail without it on some mobile or hostel networks; set the `TURN_*` environment variables to use a relay.
- Zero-dependency Web Push in `push.js`, using VAPID and RFC 8291. Each message or call gets a unique notification tag and push `Topic`, with `renotify`.
- Push is suppressed while the app is visible. On iOS 16.4+, Web Push requires a Home Screen install.
- A call notification opens the app, but it only rings if the caller is still calling.

### App experience

- Installable PWA with dark mode, a two-pane desktop layout, and a single-pane mobile layout.
- A `contenteditable` composer avoids the iOS form accessory bar. Enter sends on desktop and inserts a newline on phones.

## Latency and delivery

The **~40 ms median acknowledgment** was measured on a phone in India against the backend in Mumbai (`ap-south-1`). The browser maintains a direct WSS connection rather than polling or routing through Vercel.

**How a message travels** (text or GIF):

1. The user sends from the composer.
2. An optimistic bubble appears and the pending send is persisted in the outbox.
3. The client sends it over WSS.
4. The server deduplicates it and stores it in SQLite.
5. The sender receives an acknowledgment; the peer receives the message or a push notification.

The v26 offline outbox uses `localStorage`, survives reloads, and retries with the same `clientId` on an 8–60 second backoff. The acknowledgment reconciles the optimistic bubble.

A unique partial index on `(sender, client_id)` backs this up: on a retry the server finds the original row and returns only an ack — it does not re-deliver or re-push. (An ack confirms the server stored the message, not that the peer has seen it; seen receipts cover that.) Media uploads are also idempotent; duplicates are dropped. The WebSocket reconnects automatically, then reloads the active conversation history.

## Security model and limits

### Access and sessions

- Each user has a separate password. Password hashes use scrypt; the HMAC-authenticated session cookie lasts 30 days.
- In-app password changes require the current password, enforce an eight-character minimum, and are rate-limited.
- New hashes are stored in the SQLite `credentials` table. A password change bumps `session_version`, revoking other sessions.
- `.env` values matching `*_PASSWORD_HASH` are first-boot seeds only. An existing database row takes precedence.
- Only conversation participants can fetch its media. Rendered text is escaped.
- Backend CORS and the WebSocket Origin allowlist match the exact `FRONTEND_ORIGIN`.
- Link-preview fetches restrict internal targets and revalidate redirects to reduce SSRF risk.

### What is not protected

- **Messages and media are not end-to-end encrypted.** TLS protects them in transit, but the server can read the SQLite database and uploads. It can also see metadata.
- WebRTC encrypts calls; that protection does not extend to messages or media.
- [E2E_DESIGN.md](E2E_DESIGN.md) proposes per-device X25519 and AES-256-GCM envelopes. It is not a Signal Double Ratchet and the v1 design does not provide per-message forward secrecy.

## Why vanilla and zero-dependency

The backend runs on **Node.js 22 or later**, using built-in `node:sqlite`. `server.js` is about 46 KB and includes a hand-rolled RFC 6455 WebSocket server.

The frontend is vanilla JavaScript with no build step: about **107 KB total**, including `app.js` (~69 KB), `styles.css` (~29 KB), and `index.html` (~8 KB). Browsers run the files in `public/` directly.

For three users, the core server is auditable in one file, with no npm dependency supply chain or build pipeline. There is no `npm install` step: deployment can be a file copy and restart, and nothing beyond the app’s own code sits between keystroke and socket.

## Run locally

Requires Node.js 22 or later (use a current 22/24 LTS where built-in `node:sqlite` needs no flag; developed on Node 24) and access to the private GitHub repository. Only `SESSION_SECRET` and the three password hashes are required; everything else in `.env.example` is optional or has a localhost-friendly default.

1. Clone the repository and copy the configuration template:

   ```sh
   git clone https://github.com/Rajpragur/zr9k.git
   cd zr9k
   cp .env.example .env
   ```

2. Generate a session secret and paste it into `.env` as `SESSION_SECRET`:

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. Generate a password hash for each of the three users. `<username>` must be one of the three usernames defined in `scripts/hash-password.js`. Note the password appears in shell history — clear it or use a throwaway shell. Paste each printed `.env` line over its matching `*_PASSWORD_HASH` placeholder:

   ```sh
   node scripts/hash-password.js '<username>' '<chosen-password>'
   ```

4. Start the server and open [http://localhost:8080](http://localhost:8080):

   ```sh
   npm start
   ```

For optional Web Push, run `node scripts/gen-vapid.js` and configure the VAPID variables below. The only package scripts are `start`, `test`, and `hash`; there are no build or lint scripts.

## Tests

```sh
npm test
```

This runs `node test/test.js`: **204 checks** using throwaway passwords and a temporary database. Coverage includes authentication, conversation isolation, media permissions, SSRF protection, call signaling, the GIF no-key fallback, and outbox idempotency.

## Deployment

| Host | Role |
| --- | --- |
| `zr9k.in` | Vercel serves the static files in `public/`. |
| `api.zr9k.in` | Node.js on AWS Mumbai (`ap-south-1`) handles the API, WebSockets, and uploads. |

The browser connects directly to `api.zr9k.in`: routing WebSocket upgrades and 100 MB uploads through Vercel rewrites is not a fit for this workload, and the direct connection avoids an extra hop. Production uses a session cookie with `Domain=.zr9k.in` and sets `FRONTEND_ORIGIN` to `https://zr9k.in`.

For an all-in-one alternative, put Caddy in front of Node.js for HTTPS and proxying, and serve the static frontend from the same host.

See [DEPLOY.md](DEPLOY.md) for the runbook and [DEPLOY_AUTOMATION.md](DEPLOY_AUTOMATION.md) for the git-push auto-deploy plan. **Back up `data/`**: it holds SQLite and uploads and is not tracked by Git.

## Configuration

See [.env.example](.env.example) for the configuration template.

| Variable | Purpose |
| --- | --- |
| `PORT` / `HOST` | Node.js listen port and bind address. |
| `DB_PATH` / `UPLOAD_DIR` | SQLite database path and upload directory. |
| `SESSION_SECRET` | HMAC session-signing secret. |
| `COOKIE_SECURE` | Controls the session cookie’s `Secure` attribute. |
| `FRONTEND_ORIGIN` | Exact allowed frontend origin for CORS and WebSocket upgrades. |
| `COOKIE_DOMAIN` / `COOKIE_SAMESITE` | Session cookie domain and `SameSite` policy. |
| `*_PASSWORD_HASH` | Per-user scrypt hashes for first boot; database rows take precedence. |
| `GIPHY_API_KEY` | Optional GIPHY picker key. |
| `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | Optional WebRTC TURN relay settings. |
| `MAX_IMAGE_MB` / `MAX_VIDEO_MB` | Upload limits; defaults are 15 MB for images/GIFs and 100 MB for video. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web Push signing keys and VAPID subject. |

## Repository layout

```text
.
├── server.js                 # HTTP API, WebSocket server, SQLite, uploads
├── push.js                   # VAPID and Web Push payload encryption
├── public/
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   ├── config.js
│   ├── sw.js
│   ├── manifest.webmanifest
│   └── icon.svg
├── scripts/
│   ├── hash-password.js
│   └── gen-vapid.js
├── test/
│   └── test.js
├── DEPLOY.md
├── DEPLOY_AUTOMATION.md
├── E2E_DESIGN.md
├── ROADMAP.md
├── vercel.json
├── .env.example
└── data/                     # SQLite and uploads; gitignored, back up separately
```

## Roadmap

See [ROADMAP.md](ROADMAP.md) for planned work and [E2E_DESIGN.md](E2E_DESIGN.md) for the proposed message and media encryption design. Private project; no public license.
