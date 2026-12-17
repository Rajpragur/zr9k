# Security

zr9k is a private project for three named users, in a private repository.
All rights reserved; access to this repo grants no licence to use, copy, or
redistribute the code.

## Reporting a vulnerability

Report privately and directly to raj (the repo owner) — not in a public
issue, and please don't include real chat content, passwords, or tokens in
the report. There is no bug bounty; fixes are best-effort, but anything
touching auth or conversation isolation gets treated as urgent. Only the
current `main` / live deployment is supported.

## Security model (what is actually enforced)

- **Conversation isolation, server-side.** raj is the hub; the other two
  users can each only reach raj — no chat, media, calls, replies, or pins
  leak across conversations. Media files are served only to the two
  participants of that conversation.
- **Auth.** Per-user passwords, scrypt-hashed. `.env` hashes seed the DB on
  first boot only; the DB credential row wins after that. In-app password
  change requires the current password and revokes the user's other
  sessions (session-version bump).
- **Sessions.** HMAC-SHA256-signed cookie, `HttpOnly`, `SameSite=Lax`
  (`None` only for a cross-site preview origin, which forces `Secure`),
  `Secure` in production, 30-day lifetime.
- **Rate limits** on login and password change.
- **Origin checks.** Credentialed CORS and WebSocket upgrades allow only
  exact configured frontend origins.
- **Link previews** are fetched server-side with SSRF protection: private
  IPs, localhost, and cloud metadata endpoints are blocked, redirects are
  re-validated, with timeout/size caps. All rendered text is escaped.
- **Calls** are WebRTC peer-to-peer, DTLS-SRTP encrypted; a TURN relay, if
  configured, only forwards encrypted packets.

## Honest limits

- **No end-to-end encryption yet** for messages or media — see
  `E2E_DESIGN.md` (design only, not built). TLS protects traffic in transit,
  but whoever controls the server/disk can read the SQLite DB and uploads.
  Do not describe zr9k as E2E-encrypted until that ships.
- Web Push notifications transit Apple/Google push services (VAPID-signed,
  payload-encrypted per RFC 8291, but delivery metadata exists there).
- Three hardcoded users by design: no signup, no account recovery flow.
  Losing the production `data/` directory loses all history — backups are
  an operational responsibility, not handled by the app.

## Secrets handling

Secrets (`SESSION_SECRET`, password hashes, `GIPHY_API_KEY`,
`VAPID_PRIVATE_KEY`, TURN credentials, AWS credentials) live only in the
production `.env` (gitignored), GitHub Actions secrets, or AWS — never in
this repo, issues, or PRs. `.env.example` contains placeholders only.
Backend deploys use GitHub OIDC → AWS IAM role → SSM (no long-lived AWS
keys, no inbound SSH) once raj completes that setup; until then the deploy
job stays manual-only. If a secret is ever committed, rotate it immediately
and tell raj.
