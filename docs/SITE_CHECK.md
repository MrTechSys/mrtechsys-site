# Free website check (beta)

`/tools/site-check`: a visitor enters a website and gets a graded report on broken pages and files, accessibility
(automated), phone layout, search basics and speed. The scans run on a separate **scan runner** (the `site-scan`
repository) that asks this site for work. This site never connects to the runner, and the runner can only reach the
public internet.

```
 visitor ──▶ /tools/site-check ──▶ POST /api/site-check ──▶ D1 site_checks (queued)
                 │ polls GET /api/site-check?id= every 3 s            ▲
                 ▼                                                    │ claim / heartbeat / result
             report page ◀── done ── D1 (report) ◀──────── scan runner (site-scan, pull mode)
```

## Pieces

| File | Role |
|---|---|
| `migrations/0004_site_checks.sql` | `site_checks` (jobs and reports), `site_check_optouts`, `site_check_leads`, `site_check_feedback` |
| `shared/siteCheckApi.ts` | Visitor endpoints: start a scan, status, email the results, feedback |
| `shared/siteCheckRunnerApi.ts` | Runner endpoints (the job source) |
| `shared/site-check/target.ts` | Which addresses can be scanned |
| `shared/site-check/report.ts` | Cleans every report the runner posts; this site's own check titles |
| `shared/site-check/consent.ts` | The exact "contact me" wording, shown on the page and stored with each lead |
| `shared/siteCheckEmail.ts` | The report email and the owner's lead notice |
| `functions/api/site-check/` | Pages Functions wiring |
| `src/pages/SiteCheckPage.jsx` | The page, including the "For website owners" section the scanner's user agent links to |
| `shared/siteCheck.test.ts` | Tests against SQLite with the real migrations (`npm run test:site-check`) |

## Endpoints

Visitor (public):

| Request | Answer |
|---|---|
| `POST /api/site-check` `{url, turnstileToken}` | `202 {id, status: "queued"}`; `200 {id, status, reused: true}` for a site already waiting, running or scanned in the last day; `400` bad address; `403` Turnstile or opted-out site; `429` daily limit |
| `GET /api/site-check?id=` | `{id, status, host, target, createdAt}` plus `position` (queued), `report` (done) or `error {code, message}` (failed) |
| `POST /api/site-check/send` `{id, email, contactMe?, turnstileToken}` | `{sent, contactSaved}` |
| `POST /api/site-check/feedback` `{id, accurate, comment?}` | `{saved: true}` |

Runner (`Authorization: Bearer <SITE_CHECK_RUNNER_TOKEN>`), following site-scan `docs/JOB-PROTOCOL.md`:
`POST /api/site-check/runner/claim`, `POST /api/site-check/runner/jobs/:id/heartbeat` and
`POST /api/site-check/runner/jobs/:id/result`.

## Limits and rules

| What | Value | Where |
|---|---|---|
| New scans per visitor (IP, or IPv6 /64) | 3 a day | `SITE_CHECK_LIMITS.perIp` |
| New scans site-wide | 100 a day | `SITE_CHECK_LIMITS.global` |
| Same site again | Reuses the scan that's waiting, running or done in the last 24 h; free | `REUSE_SEC` |
| Report links | 30 days | `KEEP_SEC` |
| Emailing results | The site's shared email limits (5/hour per IP, 3/day per address, 30/day site-wide) | `shared/rateLimit.ts` |
| Feedback | 10 a day per visitor | `SITE_CHECK_LIMITS.feedbackPerIp` |
| Runner lease | 5 minutes, renewed every minute while scanning; 3 attempts | `RUNNER` in `shared/siteCheckRunnerApi.ts` |
| Waiting for a runner | 15 minutes, then "our scanner is busy or offline" | `RUNNER.queueTimeoutSec` |

All limits fail closed. Turnstile is checked before any limit is charged.

## Trust boundaries

- **Reports are untrusted.** A leaked runner token would let someone post anything, so `sanitizeReport` rebuilds
  each report from known fields: unknown checks are dropped, titles come from this site, strings and details are
  capped and the total is limited to 1 MB. The page shows report text as text; the only links it makes are to
  dequeuniversity.com accessibility rule pages.
- **Error text comes from this site.** Visitors see `ERROR_MESSAGES` for each error code, never the runner's own message.
- **Emails carry only this site's text**: the host name, grade, score, check titles and status labels.
- **The runner never sees visitors.** A job is an address and a page limit.

## Leads (the beta's lead capture)

Emailing the results is free and stores nothing about the visitor except a one-way hash of the address for about two
days, which the rate limits use. Only if the visitor ticks the box ("MrTechSys can contact me…") do we save their address,
the site, its grade and score, and the exact wording they agreed to in `site_check_leads`. Those rows are kept 12
months, and the owner gets an email (reply-to the visitor). To list them:

```sh
npx wrangler d1 execute mrtechsys-site-db --remote --command "SELECT email, host, grade, datetime(created_at,'unixepoch') FROM site_check_leads ORDER BY created_at DESC"
```

Deleting on request: `DELETE FROM site_check_leads WHERE email = '…'`.

## Opt-outs

Site owners can block the scanner in robots.txt (`User-agent: MrTechSysSiteCheck` / `Disallow: /`); the runner
always respects that. For an email request, add the host without `www.`:

```sh
npx wrangler d1 execute mrtechsys-site-db --remote --command "INSERT INTO site_check_optouts (host, note, created_at) VALUES ('acme.com', 'emailed 2026-12-01', unixepoch())"
```

## Going live (each step needs approval)

1. Apply migrations to the production D1: `0002` and `0003` (from the email check) if not done yet, then `0004`.
2. Set the Pages secret `SITE_CHECK_RUNNER_TOKEN` (`openssl rand -hex 32`). Give the same value to the runner as
   its source token (`SOURCE_TOKEN_MRTECHSYS` in site-scan's `.env`).
3. Deploy the site. Until a runner is running, scans wait 15 minutes and then say the scanner is busy.
4. Start the runner on its server, with `JOB_SOURCES` pointing at `https://mrtechsys.com/api/site-check/runner`.

`TURNSTILE_SECRET_KEY`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL` and `OWNER_ALERT_EMAIL` are the email check's existing
secrets and are reused.

## Notes

- `functions/_middleware.ts` logs every request to `telemetry_events`, including the runner's polls (about one every
  30 seconds when idle) and visitors' status polls (every 3 seconds while waiting).
- Tested end to end locally on 2026-11-27: `wrangler pages dev` with a local D1 database, plus the site-scan runner
  (pull mode, egress proxy, real Chromium). example.com went queued → leased → done (grade A); `localtest.me` came back
  `blocked`; a repeat request reused the job; a claim without the token was refused.
