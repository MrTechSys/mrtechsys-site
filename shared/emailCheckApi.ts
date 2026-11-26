// shared/emailCheckApi.ts
/**
 * The free email & domain check: POST /api/email-check runs a scan, GET /api/email-check?id= reads a saved report.
 * The Pages Function (functions/api/email-check.ts) only wires the environment in; the logic lives here so it can be
 * tested against a real SQLite database (shared/emailCheckApi.test.ts).
 *
 * A scan makes about 25 outside requests (DNS over HTTPS, the domain registry, certificate logs) and sends no email,
 * so the order is: validate → Turnstile → reuse a report of the same domain from the last 10 minutes (free, no limits
 * charged) → rate limits (per IP, and site-wide per hour to stay inside Cert Spotter's free 100 lookups an hour) →
 * scan → save. Rate limits fail closed, like the email forms. Nothing about the visitor is stored.
 */

import { checkDomain, normalizeDomain } from './domain-health/index.ts';
import type { Deps, Report } from './domain-health/index.ts';
import { clientIp, consumeLimits, limitResponse } from './rateLimit.ts';
import type { Limit, LimitResult } from './rateLimit.ts';
import type { TurnstileResult } from './turnstile.ts';

export const SCAN_LIMITS = Object.freeze({
  perIp: { limit: 10, windowSec: 3600 },   // fresh scans from one IP (or IPv6 /64) per hour
  global: { limit: 80, windowSec: 3600 },  // fresh scans for the whole site per hour (Cert Spotter allows 100 unkeyed)
});
export const REUSE_SEC = 600;              // a scan of the same domain within 10 minutes returns the saved report
export const KEEP_SEC = 30 * 86400;        // share links work for 30 days
const SELECTOR = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i;
const REPORT_ID = /^[0-9a-f]{32}$/;

/** The parts of D1 this module uses (D1Database satisfies it; tests pass a SQLite adapter). */
export interface Db {
  prepare(sql: string): { bind(...values: unknown[]): { first<T = Record<string, unknown>>(): Promise<T | null>; run(): Promise<unknown> } };
}

export interface ApiDeps {
  db?: Db;
  verifyTurnstile: (token: unknown) => Promise<TurnstileResult>;
  scan: (domain: string, selectors: string[]) => Promise<Report>;
  consume?: (db: Db, limits: Limit[], now: number) => Promise<LimitResult>;
  now: () => number;          // seconds
  randomId: () => string;     // 32 hex characters
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
const refuse = (status: number, error: string, message: string) => json({ error, message }, status);

export function randomId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function handleScan(request: Request, deps: ApiDeps): Promise<Response> {
  let body: { domain?: unknown; dkimSelector?: unknown; turnstileToken?: unknown };
  try {
    const len = Number(request.headers.get('content-length') || 0);
    const text = await request.text();
    if (len > 4096 || text.length > 4096) return refuse(413, 'TOO_LARGE', 'Request too large.');
    body = JSON.parse(text);
    if (!body || typeof body !== 'object') throw new Error('not an object');
  } catch {
    return refuse(400, 'BAD_REQUEST', 'Send JSON with a domain.');
  }

  const domain = typeof body.domain === 'string' ? normalizeDomain(body.domain) : null;
  if (!domain) return refuse(400, 'INVALID_DOMAIN', 'Enter a public domain name, like yourbusiness.com.');
  const selector = typeof body.dkimSelector === 'string' ? body.dkimSelector.trim().toLowerCase() : '';
  if (selector && !SELECTOR.test(selector)) return refuse(400, 'INVALID_SELECTOR', 'A DKIM selector is letters, numbers, dots, dashes or underscores (the part before ._domainkey).');

  const turnstile = await deps.verifyTurnstile(body.turnstileToken);
  if (!turnstile.ok) return turnstile.response;

  const db = deps.db;
  if (!db) return refuse(503, 'UNAVAILABLE', 'The check is temporarily unavailable. Please try again shortly.');
  const now = deps.now();

  try {
    const recent = await db.prepare(
      'SELECT id, report FROM email_checks WHERE domain = ? AND selectors = ? AND created_at > ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1',
    ).bind(domain, selector, now - REUSE_SEC, now).first<{ id: string; report: string }>();
    if (recent) return json({ id: recent.id, report: JSON.parse(recent.report), reused: true });
  } catch (err) {
    console.error('[email-check] report lookup failed:', err);
    return refuse(503, 'UNAVAILABLE', 'The check is temporarily unavailable. Please try again shortly.');
  }

  const limits: Limit[] = [
    { bucket: `emailcheck:ip:${clientIp(request)}`, ...SCAN_LIMITS.perIp },
    { bucket: 'emailcheck:global', ...SCAN_LIMITS.global },
  ];
  // consumeLimits only calls prepare/bind/first/run, which Db has; D1Database is the wider type it's declared with.
  const consume = deps.consume ?? ((d: Db, l: Limit[], t: number) => consumeLimits(d as unknown as D1Database, l, t));
  const limited = await consume(db, limits, now);
  if (!limited.ok) {
    const res = limitResponse(limited);
    return limited.reason === 'RATE_LIMITED'
      ? json({ error: 'RATE_LIMITED', message: 'Lots of checks are running right now. Please try again in a little while.' }, 429, { 'Retry-After': res.headers.get('Retry-After') || '60' })
      : res;
  }

  let report: Report;
  try {
    report = await deps.scan(domain, selector ? [selector] : []);
  } catch (err) {
    console.error('[email-check] scan failed:', err);
    return refuse(502, 'SCAN_FAILED', 'The check could not finish. Please try again in a few minutes.');
  }

  const id = deps.randomId();
  try {
    await db.prepare('INSERT INTO email_checks (id, domain, selectors, report, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, domain, selector, JSON.stringify(report), now, now + KEEP_SEC).run();
    await db.prepare('DELETE FROM email_checks WHERE expires_at <= ?').bind(now).run().catch(() => {});
  } catch (err) {
    // The visitor still gets the report; only the share link is missing.
    console.error('[email-check] saving the report failed:', err);
    return json({ id: null, report });
  }
  return json({ id, report });
}

export async function handleRead(request: Request, deps: Pick<ApiDeps, 'db' | 'now'>): Promise<Response> {
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!REPORT_ID.test(id)) return refuse(400, 'BAD_REQUEST', 'That report link is not valid.');
  if (!deps.db) return refuse(503, 'UNAVAILABLE', 'Reports are temporarily unavailable.');
  try {
    const row = await deps.db.prepare('SELECT report FROM email_checks WHERE id = ? AND expires_at > ?').bind(id, deps.now()).first<{ report: string }>();
    if (!row) return refuse(404, 'NOT_FOUND', 'This report has expired or does not exist. Run a new check.');
    return json({ id, report: JSON.parse(row.report) }, 200, { 'Cache-Control': 'private, max-age=300' });
  } catch (err) {
    console.error('[email-check] report read failed:', err);
    return refuse(503, 'UNAVAILABLE', 'Reports are temporarily unavailable.');
  }
}

// ── Scanner wiring for the Worker runtime ──

const IANA_BOOTSTRAP = 'https://data.iana.org/rdap/dns.json';

/** Keeps IANA's RDAP bootstrap file (about 20 KB, changes rarely) in the edge cache for a day; every other request passes straight through. */
export function withBootstrapCache(fetchFn: typeof fetch, cache: Cache | undefined): Deps['fetch'] {
  return async (url, init) => {
    if (url !== IANA_BOOTSTRAP || !cache) return fetchFn(url, init);
    try {
      const hit = await cache.match(url);
      if (hit) return hit;
    } catch { /* cache unavailable: fetch normally */ }
    const res = await fetchFn(url, init);
    if (res.ok) {
      const copy = new Response(res.clone().body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' } });
      await cache.put(url, copy).catch(() => {});
    }
    return res;
  };
}

export function workerScanner(fetchFn: typeof fetch, cache: Cache | undefined, dns: Deps['dns']): ApiDeps['scan'] {
  const deps: Deps = { dns, fetch: withBootstrapCache(fetchFn, cache), now: () => new Date() };
  return (domain, selectors) => checkDomain(domain, deps, { dkimSelectors: selectors });
}
