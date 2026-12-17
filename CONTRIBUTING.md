# Contributing

zr9k is a private, zero-dependency Node.js ≥22 messenger for exactly three
named users. This is a private repository: external contributions are not
expected or accepted, and all rights are reserved (no licence is granted by
access to this repo).

## Local setup

No `npm install` — there are no dependencies, and adding one needs raj's
explicit approval first. That constraint is load-bearing (latency, audit
surface, deploy simplicity), not an oversight.

```bash
cp .env.example .env
# generate SESSION_SECRET and paste it into .env:
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# one per user, paste each line into .env:
node scripts/hash-password.js <user> '<chosen-password>'
node server.js          # http://localhost:8080
```

Password hashes in `.env` are first-boot seeds only. Once a row exists in the
DB `credentials` table it wins, and users change passwords in-app
(sidebar → Change password), which revokes that user's other sessions.
Editing `.env` hashes later does not reset a password.

## Tests

```bash
npm test                # node test/test.js
```

168 tests, throwaway passwords and a temporary DB — no secrets, network, or
production data needed. Run them before every push; CI runs the same command
on push to `main` and on pull requests. A change that breaks a test does not
merge, and new behaviour (especially auth, conversation isolation, media
permissions, SSRF handling) should come with a test.

## Commits

Imperative summary line. Release-worthy changes get a version prefix, as in
the existing history:

```
v26: offline outbox + idempotent resend, E2E design, auto-deploy plan
v25: reply quote positive 3px gap, no negative-margin overlap, same-side alignment
```

Put the subtle "why" in the summary or body when a fix is non-obvious
(what broke, what the previous attempt got wrong). Frontend changes bump the
service-worker cache version in `public/sw.js` (and the `?v=` asset versions)
in the same commit, and say so in the message — stale SW caches are the
classic "my fix didn't deploy" trap here.

## Secrets — hard rule

Never commit `.env`, `data/`, `uploads/`, `*.db`, or any key/credential:
`SESSION_SECRET`, password hashes, `GIPHY_API_KEY`, `VAPID_PRIVATE_KEY`,
TURN credentials, AWS credentials. Secrets live only in the production
`.env`, GitHub Actions secrets, or AWS. `.env.example` carries placeholders
only. If a secret is ever committed, treat it as burned: rotate it first,
then tell raj — rewriting history alone is not a fix.

## Deploy guardrails

- Frontend: Vercel git integration from this repo (`public/` shell, no build
  step). Backend: AWS Mumbai, see `DEPLOY.md` / `DEPLOY_AUTOMATION.md`.
- `.github/workflows/deploy.yml` runs tests on push; the backend deploy job
  is manual (`workflow_dispatch`) only, until raj completes the one-time
  AWS OIDC/SSM setup. Do not switch it to auto-deploy on push without raj.
- Tests must pass before any deploy.
- Never deploy, restart production, or touch production `.env` / `data/`
  without raj's approval. `data/` (SQLite DB + uploads) is the entire chat
  history and media — deploys must never overwrite or delete it.
