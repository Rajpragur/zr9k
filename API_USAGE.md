# API usage log — zr9k deepening (raj cap: $50/project, minimise)

Rules: gpt-6.2-sol primary, gpt-6.1-terra cheap audit, gpt-6.3-astra
orchestration only, very little. Pricing per token not verified here —
spend estimate unknown, do not invent. Token counts are from API usage.

| Date | Model | Purpose | Input tok | Output tok | Total |
|---|---|---|---:|---:|---:|
| 2026-12-17 | gpt-6.1-terra | Send-path reliability audit | 218 | 832 | 1,050 |
| 2026-12-17 | gpt-6.2-sol | Idempotency/outbox design review | 228 | 607 | 835 |
| 2026-12-17 | (models list) | Verify terra model id | — | — | 0 gen |

Totals: 446 input, 1,439 output, 1,885 tokens. Astra: not used this
slice (Muse orchestrated; saving Astra for a later review if needed).
Well under any plausible $50 cap at these token counts, exact $ unknown.

## 2026-12-17 repo polish + audits (Terra workers, Sol review only, Astra none)
- README: Sol 4,028 in / 2,957 out; Terra 5,611 in / 5,332 out
- Repo hygiene/CI: Terra 1,212 in / 4,234 out
- Frontend a11y/perf audit: Terra 182,099 in / 10,310 out
- Code quality/tests audit: Terra 158,012 in / 14,302 out
- Backend security audit: Terra 30,722 in / 19,163 out
- Media flow audit: Terra 5,950 in / 7,025 out
- UX smoothness audit: Terra 94,393 in / 12,727 out; Sol 347 in / 578 out
- Design worker: cancelled stuck >10 min, usage unreported
Totals incl. earlier slice: ~482,820 input / ~78,067 output tokens.
Well inside $50 cap at any plausible pricing; exact $ unverified.

## 2026-12-17 P0 fix wave + E2E slice
- Terra SSRF plan: 254 in / 776 out
- Terra error-finder gate: 3,341 in / 1,503 out
- Sol/Astra: none this wave (Muse orchestrated/integrated)

## 2026-12-17 v28 live-test fixes (drafts, IG preview, reactions)
- Terra draft worker: 73 in / 556 out
- Terra IG preview worker: 71 in / 677 out
- Terra reactions worker: 51 in / 827 out
- Terra error-finder gate: 100 in / 170 out (summary-only, no findings; self-review caught draft-guard rapid-switch flush, fixed)
- Sol/Astra: none this wave (Muse orchestrated/integrated)
