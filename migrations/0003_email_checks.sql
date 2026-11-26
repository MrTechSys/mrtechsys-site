-- Reports from the free email & domain check (/tools/email-check, shared/emailCheckApi.ts).
-- One row per scan: the domain, any DKIM selector the visitor added, and the report JSON. No visitor data is stored
-- (no IP, no email address). The id is a random 128-bit token used as the report's share link. Rows expire after
-- 30 days and are deleted as new scans arrive; a scan of the same domain within 10 minutes reuses the last report.
CREATE TABLE IF NOT EXISTS email_checks (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  selectors TEXT NOT NULL DEFAULT '',
  report TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_checks_recent ON email_checks(domain, selectors, created_at);
CREATE INDEX IF NOT EXISTS idx_email_checks_expiry ON email_checks(expires_at);
