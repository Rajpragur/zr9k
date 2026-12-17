# zr9k auto-deploy plan (git push -> live, no OTP/zip uploads)

Status: plan + draft workflow only. Nothing pushed, no remote created,
no deploy run. Needs raj one-time setup below.

## Current pain
Frontend: Vercel Drop-to-Deploy zip + occasional emailed identity code.
Backend: zip via file storage -> EC2 Instance Connect terminal -> unzip
-> restart. Repo is local on Muse VM, no git remote, raj laptop not synced.

## Target
`git push origin main` -> tests -> frontend live on Vercel + backend
live on AWS, health-checked, rollback = revert commit / previous release.

### 1. GitHub repo (one-time, raj)
- Create private repo (e.g. `Rajpragur/zr9k`), add as `origin` here,
  push `main`. Clone on raj laptop; both sides pull/push, no zip passing.
- `.env`, `data/` already gitignored — verify before first push.

### 2. Frontend: Vercel git integration (one-time, raj clicks)
- Vercel project `zr9k` -> Settings -> Git -> connect the GitHub repo,
  production branch `main`, root directory repo root (`vercel.json`
  already sets `outputDirectory: public`, no build step).
- Every push to main auto-deploys zr9k.in; PRs get preview URLs.
  No OTP, no zip. Rollback: Vercel dashboard promote previous deployment.

### 3. Backend: GitHub Actions -> AWS (secrets once)
Preferred, no inbound SSH, no long-lived keys:
- GitHub OIDC -> AWS IAM role (trust only this repo + main branch)
  -> SSM Run Command on instance `i-0cce0f60e4f253f11`.
- One-time AWS setup (raj approves): SSM agent + IAM instance profile,
  IAM role for GitHub OIDC with `ssm:SendCommand` on that instance only.
- GitHub secrets/vars once: `AWS_ROLE_ARN`, `AWS_REGION=ap-south-1`,
  `ZR9K_INSTANCE_ID`. No SSH key, no password in repo.
- Deploy step on instance: `cd /opt/zr9k && git fetch && git reset --hard
  origin/main` (repo cloned there once, read-only deploy key or public
  read via HTTPS token), NEVER touch `.env`/`data/`, `systemctl restart
  zr9k`, then health check `curl -fs localhost:8080/healthz` +
  `https://api.zr9k.in/healthz`. Fail => `git reset --hard HEAD@{1}`,
  restart, re-check (automatic rollback), job goes red.
- Fallback if SSM blocked: dedicated SSH deploy key in GitHub secrets
  (`ZR9K_SSH_KEY`, host/user vars), rsync excluding `.env,data`, same
  restart/health/rollback. Then restrict SSH source; Actions IPs rotate,
  so SSM/OIDC is cleaner and lets public 22 close entirely.

Draft workflow: `.github/workflows/deploy.yml` — tests on every push;
deploy job is `workflow_dispatch` (manual button) until raj completes
one-time setup, then switch trigger to push-to-main.

### 4. Guardrails
- Tests must pass before any deploy job runs.
- Backend deploy only when `server.js|push.js|package.json` changed;
  frontend-only pushes skip AWS.
- SW/version bump (`public/sw.js` + `?v=`) stays manual per frontend change
  until automated in CI.
- Backups before first auto-deploy: snapshot EBS / copy `data/` — auto
  deploy without backup is faster ways to lose history.

## Frontend stack verdict: stay vanilla (for now)
Evidence: whole frontend is ~107KB uncompressed (app.js 69KB, CSS 29KB,
HTML 8KB), zero framework, optimistic UI, measured mostly <40ms on raj
phone. React+ReactDOM alone is ~140KB minified before app code, plus
build step, hydration/render overhead — it cannot beat vanilla on load
or input latency for this UI, and message RTT is network/server, not DOM.
Every responsiveness bug so far (composer cut-off, keyboard pin, gap,
accessory bar, safe-area) was iOS viewport/CSS — React fixes none of them.
Revisit only if UI complexity explodes (groups, many screens): then
Preact or Svelte + TypeScript + Vite (small bundle, compile-time), not
React. TypeScript via JSDoc/checkJs is the cheap middle step if types wanted.
