-- The free website check (/tools/site-check, shared/siteCheckApi.ts and shared/siteCheckRunnerApi.ts).
-- Scans run on a separate scan runner (the site-scan repository) that asks this site for work; see
-- docs/SITE_CHECK.md. Nothing here is reachable by the runner except through the runner endpoints.

-- One row per requested scan: the job while it waits and runs, then the report. The id is a random 128-bit token that
-- is also the report's private share link. No visitor data is stored here (no IP, no email address).
CREATE TABLE IF NOT EXISTS site_checks (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,             -- the address to scan, normalized (https://acme.com/)
  host TEXT NOT NULL,               -- its host without a leading "www.", for "once a day per site" and opt-outs
  status TEXT NOT NULL,             -- queued | leased | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_expires_at INTEGER,
  runner_id TEXT,
  report TEXT,                      -- JSON, when done
  error_code TEXT,                  -- when failed: invalid | blocked | timeout | cancelled | failed | expired
  error_message TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_site_checks_queue ON site_checks(status, created_at);
CREATE INDEX IF NOT EXISTS idx_site_checks_host ON site_checks(host, created_at);
CREATE INDEX IF NOT EXISTS idx_site_checks_expiry ON site_checks(expires_at);

-- Sites whose owners asked not to be scanned (added by hand for now; robots.txt rules for MrTechSysSiteCheck are
-- always respected by the scanner as well).
CREATE TABLE IF NOT EXISTS site_check_optouts (
  host TEXT PRIMARY KEY,
  note TEXT,
  created_at INTEGER NOT NULL
);

-- Visitors who asked to be contacted about their report (the "MrTechSys can contact me" box). Only stored with that
-- consent; the wording they agreed to is stored with it. Kept 12 months, deleted on request.
CREATE TABLE IF NOT EXISTS site_check_leads (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  site_check_id TEXT NOT NULL,
  host TEXT NOT NULL,
  grade TEXT,
  score INTEGER,
  consent TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_site_check_leads_created ON site_check_leads(created_at);
CREATE INDEX IF NOT EXISTS idx_site_check_leads_expiry ON site_check_leads(expires_at);

-- "Was this accurate?" answers during the beta. No visitor data.
CREATE TABLE IF NOT EXISTS site_check_feedback (
  id TEXT PRIMARY KEY,
  site_check_id TEXT NOT NULL,
  accurate INTEGER NOT NULL,        -- 1 yes, 0 no
  comment TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_site_check_feedback_check ON site_check_feedback(site_check_id);
