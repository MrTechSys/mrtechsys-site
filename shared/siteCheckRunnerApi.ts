// shared/siteCheckRunnerApi.ts
/**
 * The job source for the website check's scan runner (the site-scan repository, pull mode). The runner asks for work;
 * this site never connects to it. Protocol: site-scan docs/JOB-PROTOCOL.md (claim → heartbeat → result, with leases).
 *
 *   POST /api/site-check/runner/claim                 {runnerId}           → 200 {job} | 204
 *   POST /api/site-check/runner/jobs/:id/heartbeat    {leaseToken}         → 200 {leaseExpiresAt} | 409
 *   POST /api/site-check/runner/jobs/:id/result       {leaseToken, result} → 200 | 400 | 409
 *
 * All three need `Authorization: Bearer <SITE_CHECK_RUNNER_TOKEN>` (a Pages secret, 32+ characters), compared in
 * constant time; without the secret configured every call is refused. Claims are a single UPDATE … RETURNING, so two
 * runners can't get the same job. Leases last 5 minutes; an expired lease puts the job back in the line, up to 3
 * attempts. Jobs nobody picks up within 15 minutes fail with "busy", so a visitor never waits forever.
 *
 * Posted reports are untrusted (shared/site-check/report.ts rebuilds them), and the runner's error text is never shown:
 * visitors see this site's own message for each error code.
 */

import type { Db } from './emailCheckApi.ts';
import { MAX_REPORT_BYTES, sanitizeReport } from './site-check/report.ts';

export const RUNNER = Object.freeze({
  leaseSec: 300,
  maxAttempts: 3,
  queueTimeoutSec: 900,
  maxPages: 10,
});

/** What visitors see for each way a scan can fail. The runner's own message is not used. */
export const ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  invalid: "That address can't be scanned. Enter a public website address, like yourbusiness.com.",
  blocked: "That address doesn't lead to a public website (it points to a private network or doesn't exist), so it can't be scanned.",
  timeout: 'The site took too long to scan. Try again later, or try a single page of it.',
  cancelled: "We couldn't finish this scan. Please try again in a few minutes.",
  failed: "We couldn't finish this scan. Please try again in a few minutes.",
  expired: 'Our scanner is busy or offline right now. Please try again later.',
});

export interface RunnerDeps {
  db?: Db;
  /** SITE_CHECK_RUNNER_TOKEN. */
  token?: string;
  now: () => number;          // seconds
  randomToken: () => string;  // lease tokens
}

const json = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const refuse = (status: number, error: string) => json({ error }, status);
const JOB_ID = /^[0-9a-f]{32}$/;

async function digest(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

/** True only for `Bearer <token>` with the configured token (32+ characters). Constant time over the digests. */
export async function runnerAuthorized(request: Request, token: string | undefined): Promise<boolean> {
  if (!token || token.length < 32) return false;
  const m = /^Bearer (.{1,512})$/.exec(request.headers.get('authorization') || '');
  if (!m) return false;
  const [a, b] = await Promise.all([digest(m[1]), digest(token)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function readJson(request: Request, max: number): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) return { ok: false, response: refuse(413, 'TOO_LARGE') };
  const text = await request.text();
  if (text.length > max) return { ok: false, response: refuse(413, 'TOO_LARGE') };
  try {
    const body = text ? JSON.parse(text) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return { ok: true, body };
  } catch {
    return { ok: false, response: refuse(400, 'BAD_JSON') };
  }
}

/** Expired leases go back in the line (or fail after the last attempt); jobs waiting too long fail as "busy". */
export async function sweepJobs(db: Db, now: number): Promise<void> {
  await db.prepare(`UPDATE site_checks SET status = 'failed', error_code = 'failed', error_message = ?, lease_token = NULL, finished_at = ?
    WHERE status = 'leased' AND lease_expires_at <= ? AND attempts >= ?`).bind(ERROR_MESSAGES.failed, now, now, RUNNER.maxAttempts).run();
  await db.prepare(`UPDATE site_checks SET status = 'queued', lease_token = NULL, runner_id = NULL
    WHERE status = 'leased' AND lease_expires_at <= ?`).bind(now).run();
  await db.prepare(`UPDATE site_checks SET status = 'failed', error_code = 'expired', error_message = ?, finished_at = ?
    WHERE status = 'queued' AND created_at <= ?`).bind(ERROR_MESSAGES.expired, now, now - RUNNER.queueTimeoutSec).run();
}

async function guard(request: Request, deps: RunnerDeps): Promise<Response | null> {
  if (request.method !== 'POST') return refuse(405, 'METHOD');
  // A missing or too-short secret is a configuration problem, not a bad caller.
  if (!deps.db || !deps.token || deps.token.length < 32) return refuse(503, 'UNAVAILABLE');
  if (!(await runnerAuthorized(request, deps.token))) return refuse(401, 'UNAUTHORIZED');
  return null;
}

export async function handleClaim(request: Request, deps: RunnerDeps): Promise<Response> {
  const refused = await guard(request, deps);
  if (refused) return refused;
  const parsed = await readJson(request, 4096);
  if (!parsed.ok) return parsed.response;
  const runnerId = typeof parsed.body.runnerId === 'string' ? parsed.body.runnerId.slice(0, 64) : '';
  const db = deps.db!;
  const now = deps.now();
  try {
    await sweepJobs(db, now);
    const leaseToken = deps.randomToken();
    const expires = now + RUNNER.leaseSec;
    // One statement: the inner SELECT and the UPDATE can't be split by another runner's claim.
    const job = await db.prepare(`UPDATE site_checks
      SET status = 'leased', attempts = attempts + 1, lease_token = ?, lease_expires_at = ?, runner_id = ?, started_at = COALESCE(started_at, ?)
      WHERE id = (SELECT id FROM site_checks WHERE status = 'queued' ORDER BY created_at, id LIMIT 1) AND status = 'queued'
      RETURNING id, target`).bind(leaseToken, expires, runnerId, now).first<{ id: string; target: string }>();
    if (!job) return json(undefined, 204);
    return json({ job: { id: job.id, url: job.target, maxPages: RUNNER.maxPages, leaseToken, leaseExpiresAt: new Date(expires * 1000).toISOString() } });
  } catch (err) {
    console.error('[site-check] claim failed:', err);
    return refuse(503, 'UNAVAILABLE');
  }
}

export async function handleHeartbeat(request: Request, id: string, deps: RunnerDeps): Promise<Response> {
  const refused = await guard(request, deps);
  if (refused) return refused;
  if (!JOB_ID.test(id)) return refuse(404, 'NOT_FOUND');
  const parsed = await readJson(request, 4096);
  if (!parsed.ok) return parsed.response;
  const leaseToken = parsed.body.leaseToken;
  if (typeof leaseToken !== 'string' || !leaseToken) return refuse(409, 'LEASE_LOST');
  const now = deps.now();
  try {
    const row = await deps.db!.prepare(`UPDATE site_checks SET lease_expires_at = ?
      WHERE id = ? AND status = 'leased' AND lease_token = ? AND lease_expires_at > ? RETURNING lease_expires_at`)
      .bind(now + RUNNER.leaseSec, id, leaseToken, now).first<{ lease_expires_at: number }>();
    if (!row) return refuse(409, 'LEASE_LOST');
    return json({ leaseExpiresAt: new Date(Number(row.lease_expires_at) * 1000).toISOString() });
  } catch (err) {
    console.error('[site-check] heartbeat failed:', err);
    return refuse(503, 'UNAVAILABLE');
  }
}

const RETRYABLE: Record<string, number> = { cancelled: RUNNER.maxAttempts, failed: RUNNER.maxAttempts, timeout: 2 };

export async function handleResult(request: Request, id: string, deps: RunnerDeps): Promise<Response> {
  const refused = await guard(request, deps);
  if (refused) return refused;
  if (!JOB_ID.test(id)) return refuse(404, 'NOT_FOUND');
  const parsed = await readJson(request, MAX_REPORT_BYTES + 4096);
  if (!parsed.ok) return parsed.response;
  const { leaseToken, result } = parsed.body as { leaseToken?: unknown; result?: Record<string, unknown> };
  if (typeof leaseToken !== 'string' || !leaseToken) return refuse(409, 'LEASE_LOST');
  if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') return refuse(400, 'BAD_RESULT');
  const db = deps.db!;
  const now = deps.now();
  const owned = 'id = ? AND status = \'leased\' AND lease_token = ?';

  try {
    if (result.ok) {
      const report = sanitizeReport(result.report);
      if (!report) {
        // A broken report would leave the visitor waiting; fail the job (with our message) and tell the runner.
        const row = await db.prepare(`UPDATE site_checks SET status = 'failed', error_code = 'failed', error_message = ?, lease_token = NULL, finished_at = ? WHERE ${owned} RETURNING id`)
          .bind(ERROR_MESSAGES.failed, now, id, leaseToken).first();
        return row ? refuse(400, 'BAD_REPORT') : refuse(409, 'LEASE_LOST');
      }
      const row = await db.prepare(`UPDATE site_checks SET status = 'done', report = ?, error_code = NULL, error_message = NULL, lease_token = NULL, finished_at = ? WHERE ${owned} RETURNING id`)
        .bind(JSON.stringify(report), now, id, leaseToken).first();
      return row ? json({ ok: true }) : refuse(409, 'LEASE_LOST');
    }

    const code = typeof result.code === 'string' && result.code in ERROR_MESSAGES && result.code !== 'expired' ? result.code : 'failed';
    const current = await db.prepare(`SELECT attempts FROM site_checks WHERE ${owned}`).bind(id, leaseToken).first<{ attempts: number }>();
    if (!current) return refuse(409, 'LEASE_LOST');
    const retry = Number(current.attempts) < (RETRYABLE[code] ?? 0);
    const row = retry
      ? await db.prepare(`UPDATE site_checks SET status = 'queued', lease_token = NULL, runner_id = NULL WHERE ${owned} RETURNING id`).bind(id, leaseToken).first()
      : await db.prepare(`UPDATE site_checks SET status = 'failed', error_code = ?, error_message = ?, lease_token = NULL, finished_at = ? WHERE ${owned} RETURNING id`)
        .bind(code, ERROR_MESSAGES[code], now, id, leaseToken).first();
    return row ? json({ ok: true, retried: retry }) : refuse(409, 'LEASE_LOST');
  } catch (err) {
    console.error('[site-check] saving a result failed:', err);
    return refuse(503, 'UNAVAILABLE');
  }
}

export function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
