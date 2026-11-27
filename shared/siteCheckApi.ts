// shared/siteCheckApi.ts
/**
 * The free website check (beta), visitor side. Scans run on the scan runner, which claims them from this site
 * (shared/siteCheckRunnerApi.ts); here a request only queues a job and the page polls for it.
 *
 *   POST /api/site-check           {url, turnstileToken}                    → 202 {id, status} (or 200 when reused)
 *   GET  /api/site-check?id=       → {id, status, host, position?, report?, error?}
 *   POST /api/site-check/send      {id, email, contactMe?, turnstileToken}  → {sent, contactSaved}
 *   POST /api/site-check/feedback  {id, accurate, comment?}                 → {saved}
 *
 * Order for a new scan: validate → Turnstile → opt-out list → reuse (a scan of the same site that's waiting, running,
 * or finished in the last day: free, no limits charged) → rate limits (per IP per day, site-wide per day; both fail
 * closed) → queue. Nothing about the visitor is stored with a scan.
 *
 * Emailing a report uses the site's shared email limits (shared/rateLimit.ts), like the email check. The email carries
 * only text this site wrote (shared/siteCheckEmail.ts). If the visitor ticks "MrTechSys can contact me", their address
 * is saved as a lead with the exact wording they agreed to (site_check_leads, 12 months) and the owner is told.
 */

import type { Db } from './emailCheckApi.ts';
import { isSingleEmail, cleanText } from './emailSafety.ts';
import { clientIp, consumeLimits, emailLimits, limitResponse } from './rateLimit.ts';
import type { Limit, LimitResult } from './rateLimit.ts';
import { normalizeTarget } from './site-check/target.ts';
import { CONSENT_TEXT } from './site-check/consent.ts';
import type { SiteReport } from './site-check/report.ts';
import { siteLeadEmail, siteReportEmail } from './siteCheckEmail.ts';
import type { Email } from './emailCheckEmail.ts';
import { ERROR_MESSAGES, RUNNER } from './siteCheckRunnerApi.ts';
import type { TurnstileResult } from './turnstile.ts';
import { SITE_ORIGIN } from './reportSections.ts';

export { CONSENT_TEXT };
export const SITE_CHECK_LIMITS = Object.freeze({
  perIp: { limit: 3, windowSec: 86400 },      // new scans from one IP (or IPv6 /64) per day
  global: { limit: 100, windowSec: 86400 },   // new scans for the whole site per day (browser time costs money)
  feedbackPerIp: { limit: 10, windowSec: 86400 },
});
export const REUSE_SEC = 86400;               // each site is scanned at most once a day; repeats get that report
export const KEEP_SEC = 30 * 86400;           // report links work for 30 days
export const LEAD_KEEP_SEC = 365 * 86400;     // leads are kept 12 months
export const siteReportUrl = (id: string) => `${SITE_ORIGIN}/tools/site-check/${id}`;
const ID = /^[0-9a-f]{32}$/;

export interface SiteCheckDeps {
  db?: Db;
  verifyTurnstile: (token: unknown) => Promise<TurnstileResult>;
  consume?: (db: Db, limits: Limit[], now: number) => Promise<LimitResult>;
  now: () => number;          // seconds
  randomId: () => string;     // 32 hex characters
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const refuse = (status: number, error: string, message: string) => json({ error, message }, status);
const defaultConsume = (d: Db, l: Limit[], t: number) => consumeLimits(d as unknown as D1Database, l, t);

async function readBody(request: Request, hint: string): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  try {
    const len = Number(request.headers.get('content-length') || 0);
    const text = await request.text();
    if (len > 4096 || text.length > 4096) return { ok: false, response: refuse(413, 'TOO_LARGE', 'Request too large.') };
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return { ok: true, body };
  } catch {
    return { ok: false, response: refuse(400, 'BAD_REQUEST', hint) };
  }
}

const UNAVAILABLE = () => refuse(503, 'UNAVAILABLE', 'The website check is temporarily unavailable. Please try again shortly.');

export async function handleCreate(request: Request, deps: SiteCheckDeps): Promise<Response> {
  const parsed = await readBody(request, 'Send JSON with a website address.');
  if (!parsed.ok) return parsed.response;
  const target = normalizeTarget(parsed.body.url);
  if (!target) return refuse(400, 'INVALID_URL', 'Enter a public website address, like yourbusiness.com.');

  const turnstile = await deps.verifyTurnstile(parsed.body.turnstileToken);
  if (!turnstile.ok) return turnstile.response;

  const db = deps.db;
  if (!db) return UNAVAILABLE();
  const now = deps.now();

  try {
    const optedOut = await db.prepare('SELECT 1 AS x FROM site_check_optouts WHERE host = ?').bind(target.host).first();
    if (optedOut) return refuse(403, 'OPTED_OUT', "This site's owner asked us not to scan it.");
    const recent = await db.prepare(`SELECT id, status FROM site_checks WHERE host = ? AND expires_at > ?
      AND (status IN ('queued', 'leased') OR (status = 'done' AND created_at > ?)) ORDER BY created_at DESC LIMIT 1`)
      .bind(target.host, now, now - REUSE_SEC).first<{ id: string; status: string }>();
    if (recent) return json({ id: recent.id, status: recent.status, reused: true });
  } catch (err) {
    console.error('[site-check] lookup failed:', err);
    return UNAVAILABLE();
  }

  const limited = await (deps.consume ?? defaultConsume)(db, [
    { bucket: `sitecheck:ip:${clientIp(request)}`, ...SITE_CHECK_LIMITS.perIp },
    { bucket: 'sitecheck:global', ...SITE_CHECK_LIMITS.global },
  ], now);
  if (!limited.ok) {
    if (limited.reason !== 'RATE_LIMITED') return limitResponse(limited);
    return json({ error: 'RATE_LIMITED', message: "You've reached today's limit for free website checks (or we have). Please try again tomorrow." }, 429, { 'Retry-After': String(Math.max(1, limited.retryAfterSec)) });
  }

  const id = deps.randomId();
  try {
    await db.prepare(`INSERT INTO site_checks (id, target, host, status, created_at, expires_at) VALUES (?, ?, ?, 'queued', ?, ?)`)
      .bind(id, target.url, target.host, now, now + KEEP_SEC).run();
    // Housekeeping; not part of the answer.
    await db.prepare('DELETE FROM site_checks WHERE expires_at <= ?').bind(now).run().catch(() => {});
    await db.prepare('DELETE FROM site_check_leads WHERE expires_at <= ?').bind(now).run().catch(() => {});
  } catch (err) {
    console.error('[site-check] queueing failed:', err);
    return UNAVAILABLE();
  }
  return json({ id, status: 'queued' }, 202);
}

interface Row { id: string; target: string; host: string; status: string; report: string | null; error_code: string | null; error_message: string | null; created_at: number; expires_at: number }

export async function handleStatus(request: Request, deps: Pick<SiteCheckDeps, 'db' | 'now'>): Promise<Response> {
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!ID.test(id)) return refuse(400, 'BAD_REQUEST', 'That report link is not valid.');
  if (!deps.db) return UNAVAILABLE();
  const now = deps.now();
  try {
    let row = await deps.db.prepare('SELECT id, target, host, status, report, error_code, error_message, created_at, expires_at FROM site_checks WHERE id = ? AND expires_at > ?')
      .bind(id, now).first<Row>();
    if (!row) return refuse(404, 'NOT_FOUND', 'This report has expired or does not exist. Run a new check.');
    // No runner has picked it up in time: say so instead of leaving the visitor waiting.
    if (row.status === 'queued' && Number(row.created_at) <= now - RUNNER.queueTimeoutSec) {
      await deps.db.prepare(`UPDATE site_checks SET status = 'failed', error_code = 'expired', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'`)
        .bind(ERROR_MESSAGES.expired, now, id).run();
      row = { ...row, status: 'failed', error_code: 'expired', error_message: ERROR_MESSAGES.expired };
    }
    const base = { id: row.id, status: row.status, host: row.host, target: row.target, createdAt: new Date(Number(row.created_at) * 1000).toISOString() };
    if (row.status === 'done' && row.report) return json({ ...base, report: JSON.parse(row.report) }, 200, { 'Cache-Control': 'private, max-age=300' });
    if (row.status === 'failed') return json({ ...base, error: { code: row.error_code || 'failed', message: ERROR_MESSAGES[row.error_code || 'failed'] || ERROR_MESSAGES.failed } });
    let position = 0;
    if (row.status === 'queued') {
      const ahead = await deps.db.prepare(`SELECT COUNT(*) AS n FROM site_checks WHERE status = 'queued' AND (created_at < ? OR (created_at = ? AND id < ?))`)
        .bind(row.created_at, row.created_at, row.id).first<{ n: number }>();
      position = Number(ahead?.n || 0);
    }
    return json({ ...base, position });
  } catch (err) {
    console.error('[site-check] status read failed:', err);
    return UNAVAILABLE();
  }
}

// ── "Email me the results" ──

export interface SendDeps extends Pick<SiteCheckDeps, 'db' | 'verifyTurnstile' | 'consume' | 'now' | 'randomId'> {
  sendEmail?: (msg: Email & { to: string; replyTo?: string }) => Promise<boolean>;
  ownerEmail?: string;
}

export async function handleSend(request: Request, deps: SendDeps): Promise<Response> {
  const parsed = await readBody(request, 'Send JSON with a report id and an email address.');
  if (!parsed.ok) return parsed.response;
  const { body } = parsed;
  const id = typeof body.id === 'string' ? body.id : '';
  if (!ID.test(id)) return refuse(400, 'BAD_REQUEST', 'That report link is not valid.');
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (!isSingleEmail(email)) return refuse(400, 'INVALID_EMAIL', 'Enter one email address, like you@yourbusiness.com.');
  if (body.contactMe !== undefined && typeof body.contactMe !== 'boolean') return refuse(400, 'BAD_REQUEST', 'contactMe must be true or false.');
  const contactMe = body.contactMe === true;

  const send = deps.sendEmail;
  if (!send) return refuse(503, 'UNAVAILABLE', 'Emailing reports is temporarily unavailable.');
  const turnstile = await deps.verifyTurnstile(body.turnstileToken);
  if (!turnstile.ok) return turnstile.response;
  const db = deps.db;
  if (!db) return refuse(503, 'UNAVAILABLE', 'Emailing reports is temporarily unavailable.');
  const now = deps.now();

  let saved: { report: SiteReport; host: string; expiresAt: number };
  try {
    const row = await db.prepare(`SELECT host, report, expires_at FROM site_checks WHERE id = ? AND status = 'done' AND expires_at > ?`).bind(id, now)
      .first<{ host: string; report: string; expires_at: number }>();
    if (!row) return refuse(404, 'NOT_FOUND', 'This report has expired, is still running, or does not exist.');
    saved = { report: JSON.parse(row.report), host: row.host, expiresAt: Number(row.expires_at) };
  } catch (err) {
    console.error('[site-check] report read for email failed:', err);
    return refuse(503, 'UNAVAILABLE', 'Emailing reports is temporarily unavailable.');
  }

  const limited = await (deps.consume ?? defaultConsume)(db, await emailLimits(request, email), now);
  if (!limited.ok) return limitResponse(limited);

  const link = siteReportUrl(id);
  try {
    if (!(await send({ to: email, ...siteReportEmail(saved.report, saved.host, link, saved.expiresAt) }))) throw new Error('provider refused');
  } catch (err) {
    console.error('[site-check] sending the report failed:', err);
    return refuse(502, 'SEND_FAILED', "We couldn't send the email right now. Please try again later.");
  }

  // Only with the box ticked: save the lead (with the wording agreed to), then tell the owner. Best effort; the
  // visitor already has their email.
  let contactSaved = false;
  if (contactMe) {
    try {
      await db.prepare(`INSERT INTO site_check_leads (id, email, site_check_id, host, grade, score, consent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(deps.randomId(), email.toLowerCase(), id, saved.host, saved.report.grade, Number(saved.report.score) || 0, CONSENT_TEXT, now, now + LEAD_KEEP_SEC).run();
      contactSaved = true;
    } catch (err) {
      console.error('[site-check] saving the lead failed:', err);
    }
    if (contactSaved && deps.ownerEmail) {
      try { await send({ to: deps.ownerEmail, replyTo: email, ...siteLeadEmail(saved.report, saved.host, link, email) }); } catch (err) { console.error('[site-check] owner notice failed:', err); }
    }
  }
  return json({ sent: true, contactSaved });
}

// ── "Was this accurate?" ──

export async function handleFeedback(request: Request, deps: Pick<SiteCheckDeps, 'db' | 'consume' | 'now' | 'randomId'>): Promise<Response> {
  const parsed = await readBody(request, 'Send JSON with a report id and whether it was accurate.');
  if (!parsed.ok) return parsed.response;
  const { body } = parsed;
  const id = typeof body.id === 'string' ? body.id : '';
  if (!ID.test(id) || typeof body.accurate !== 'boolean') return refuse(400, 'BAD_REQUEST', 'Send a report id and accurate: true or false.');
  if (body.comment !== undefined && typeof body.comment !== 'string') return refuse(400, 'BAD_REQUEST', 'comment must be text.');
  const comment = cleanText(body.comment ?? '', 500);
  const db = deps.db;
  if (!db) return UNAVAILABLE();
  const now = deps.now();
  try {
    const row = await db.prepare(`SELECT 1 AS x FROM site_checks WHERE id = ? AND status = 'done' AND expires_at > ?`).bind(id, now).first();
    if (!row) return refuse(404, 'NOT_FOUND', 'That report has expired or does not exist.');
  } catch (err) {
    console.error('[site-check] feedback lookup failed:', err);
    return UNAVAILABLE();
  }
  const limited = await (deps.consume ?? defaultConsume)(db, [{ bucket: `sitecheck-feedback:ip:${clientIp(request)}`, ...SITE_CHECK_LIMITS.feedbackPerIp }], now);
  if (!limited.ok) return limitResponse(limited);
  try {
    await db.prepare('INSERT INTO site_check_feedback (id, site_check_id, accurate, comment, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(deps.randomId(), id, body.accurate ? 1 : 0, comment || null, now).run();
  } catch (err) {
    console.error('[site-check] saving feedback failed:', err);
    return UNAVAILABLE();
  }
  return json({ saved: true });
}
