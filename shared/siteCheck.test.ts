// Run: npm run test:site-check   (Node 22.18+; uses the built-in node:sqlite with the real migrations)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from './emailCheckApi.ts';
import { CONSENT_TEXT, KEEP_SEC, REUSE_SEC, SITE_CHECK_LIMITS, handleCreate, handleFeedback, handleSend, handleStatus } from './siteCheckApi.ts';
import type { SendDeps, SiteCheckDeps } from './siteCheckApi.ts';
import { ERROR_MESSAGES, RUNNER, handleClaim, handleHeartbeat, handleResult, runnerAuthorized } from './siteCheckRunnerApi.ts';
import type { RunnerDeps } from './siteCheckRunnerApi.ts';
import { normalizeTarget } from './site-check/target.ts';
import { CHECK_TITLES, sanitizeReport } from './site-check/report.ts';
import { siteReportEmail } from './siteCheckEmail.ts';

function testDb(): Db & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  for (const f of ['0002_rate_counters.sql', '0004_site_checks.sql']) raw.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
  return {
    raw,
    prepare(sql) {
      return {
        bind(...values) {
          const params = values as (string | number | null)[];
          return {
            async first<T>() { return (raw.prepare(sql).get(...params) as T | undefined) ?? null; },
            async run() { return raw.prepare(sql).run(...params); },
          };
        },
      };
    },
  };
}

const T0 = 1_795_000_000;
const TOKEN = 'r'.repeat(40);
/** A report shaped like the scanner's (site-scan src/types.ts Report). */
const engineReport = (site = 'https://acme.com/') => ({
  site, score: 70, grade: 'C', scannedAt: '2026-11-27T12:00:00.000Z',
  checks: [
    { id: 'reachable', title: 'Site loads', status: 'pass', severity: 'none', summary: 'Your site loaded.', fix: '' },
    { id: 'accessibility', title: 'Accessibility (automated checks)', status: 'fail', severity: 'high', summary: '12 elements have issues.', fix: 'Add labels.', details: { violations: [{ id: 'label', nodes: 3 }] } },
    { id: 'titles', title: 'Page titles', status: 'warn', severity: 'low', summary: '3 pages share a title.', fix: 'Give each page its own title.' },
  ],
  notChecked: ['Automated tools find only some accessibility problems.'],
  pages: [{ url: 'https://acme.com/', status: 200, foundVia: 'start' }, { url: 'https://acme.com/about', status: 200, foundVia: 'link' }],
});

function setup() {
  const db = testDb();
  let clock = T0;
  let n = 0;
  const sent: { to: string; subject: string; html: string; text: string; replyTo?: string }[] = [];
  const id = () => (++n).toString(16).padStart(32, '0');
  const visitor: SiteCheckDeps = {
    db,
    verifyTurnstile: async (token) => (token === 'good' ? { ok: true } : { ok: false, response: new Response('{"error":"VERIFICATION_FAILED"}', { status: 403 }) }),
    now: () => clock,
    randomId: id,
  };
  const runner: RunnerDeps = { db, token: TOKEN, now: () => clock, randomToken: () => `lease-${++n}-${'x'.repeat(20)}` };
  const send: SendDeps = { ...visitor, sendEmail: async (m) => { sent.push(m); return true; }, ownerEmail: 'owner@mrtechsys.com' };
  return { db, visitor, runner, send, sent, tick: (s: number) => { clock += s; }, now: () => clock };
}

const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://mrtechsys.com${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.7', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const runnerReq = (path: string, body: unknown, token = TOKEN) => req(`/api/site-check/runner${path}`, body, { authorization: `Bearer ${token}` });
const status = (id: string) => new Request(`https://mrtechsys.com/api/site-check?id=${id}`);
const read = async (res: Response) => ({ status: res.status, body: (res.status === 204 ? null : await res.json()) as any, headers: res.headers });
const create = async (s: ReturnType<typeof setup>, url = 'acme.com', ip = '203.0.113.7') => read(await handleCreate(req('/api/site-check', { url, turnstileToken: 'good' }, { 'CF-Connecting-IP': ip }), s.visitor));
const claim = async (s: ReturnType<typeof setup>) => read(await handleClaim(runnerReq('/claim', { runnerId: 'box-1' }), s.runner));
const result = async (s: ReturnType<typeof setup>, id: string, lease: string, r: unknown) => read(await handleResult(runnerReq(`/jobs/${id}/result`, { leaseToken: lease, result: r }), id, s.runner));

// ── Addresses ──

test('normalizeTarget: public names on standard ports only; hash routes kept', () => {
  assert.deepEqual(normalizeTarget(' Acme.com '), { url: 'https://acme.com/', host: 'acme.com' });
  assert.deepEqual(normalizeTarget('http://www.acme.com/about?x=1#top'), { url: 'http://www.acme.com/about?x=1', host: 'acme.com' });
  assert.equal(normalizeTarget('acme.com/#/pricing')?.url, 'https://acme.com/#/pricing');
  for (const bad of ['', 42, null, 'localhost', '127.0.0.1', 'http://[::1]/', '10.0.0.1', 'acme.com:8080', 'printer.local', 'db.internal', 'x.test', 'ftp://acme.com', 'https://u:p@acme.com', 'acme', '-bad-.com', 'x'.repeat(2001)]) {
    assert.equal(normalizeTarget(bad), null, String(bad));
  }
});

// ── Visitor: starting a scan ──

test('a new scan is queued after Turnstile and the limits; bad input never reaches Turnstile', async () => {
  const s = setup();
  const strict = { ...s.visitor, verifyTurnstile: async () => { throw new Error('should not be called'); } };
  assert.equal((await handleCreate(req('/api/site-check', 'nope'), strict)).status, 400);
  assert.equal((await read(await handleCreate(req('/api/site-check', { url: '10.0.0.1' }), strict))).body.error, 'INVALID_URL');
  assert.equal((await handleCreate(req('/api/site-check', { url: 'x'.repeat(5000) }), strict)).status, 413);
  assert.equal((await handleCreate(req('/api/site-check', { url: 'acme.com', turnstileToken: 'bad' }), s.visitor)).status, 403);
  const r = await create(s);
  assert.equal(r.status, 202);
  assert.deepEqual(r.body, { id: '1'.padStart(32, '0'), status: 'queued' });
  const row = s.db.raw.prepare('SELECT target, host, status, expires_at FROM site_checks').get() as any;
  assert.deepEqual({ ...row }, { target: 'https://acme.com/', host: 'acme.com', status: 'queued', expires_at: T0 + KEEP_SEC });
});

test('each site is scanned at most once a day: waiting, running and recent scans are reused, free', async () => {
  const s = setup();
  const first = await create(s, 'acme.com');
  const again = await create(s, 'https://www.acme.com/contact', '198.51.100.1');
  assert.deepEqual(again.body, { id: first.body.id, status: 'queued', reused: true });
  const c = await claim(s);
  await result(s, c.body.job.id, c.body.job.leaseToken, { ok: true, report: engineReport() });
  assert.equal((await create(s)).body.reused, true);
  // Reuses are free: only the first request was charged.
  assert.equal(s.db.raw.prepare("SELECT count FROM rate_counters WHERE bucket = 'sitecheck:ip:203.0.113.7'").get()!.count, 1);
  s.tick(REUSE_SEC - 10);
  assert.equal((await create(s)).body.reused, true);
  s.tick(20);
  const fresh = await create(s);
  assert.equal(fresh.status, 202);
  assert.notEqual(fresh.body.id, first.body.id);
});

test('daily limits per visitor and site-wide; the limiter failing refuses (fails closed)', async () => {
  const s = setup();
  for (let i = 0; i < SITE_CHECK_LIMITS.perIp.limit; i++) assert.equal((await create(s, `site${i}.com`)).status, 202);
  const over = await create(s, 'one-more.com');
  assert.equal(over.status, 429);
  assert.match(over.body.message, /today's limit/);
  assert.equal((await create(s, 'one-more.com', '198.51.100.9')).status, 202);
  const down = await read(await handleCreate(req('/api/site-check', { url: 'acme.org', turnstileToken: 'good' }), { ...s.visitor, consume: async () => ({ ok: false, reason: 'LIMITER_UNAVAILABLE', retryAfterSec: 60 }) }));
  assert.equal(down.status, 503);
});

test('sites whose owners opted out are refused before any limit is charged', async () => {
  const s = setup();
  s.db.raw.prepare('INSERT INTO site_check_optouts (host, created_at) VALUES (?, ?)').run('acme.com', T0);
  const r = await create(s, 'www.acme.com');
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'OPTED_OUT');
  assert.equal(s.db.raw.prepare('SELECT COUNT(*) AS n FROM rate_counters').get()!.n, 0);
});

// ── Visitor: waiting for it ──

test('status: position in line while queued, then the report; unknown and expired ids are 404', async () => {
  const s = setup();
  const a = await create(s, 'a.com', '198.51.100.1');
  s.tick(1);
  const b = await create(s, 'b.com', '198.51.100.2');
  assert.deepEqual((await read(await handleStatus(status(b.body.id), s.visitor))).body, { id: b.body.id, status: 'queued', host: 'b.com', target: 'https://b.com/', createdAt: new Date((T0 + 1) * 1000).toISOString(), position: 1 });
  const c = await claim(s);
  assert.equal(c.body.job.id, a.body.id);
  assert.equal((await read(await handleStatus(status(a.body.id), s.visitor))).body.status, 'leased');
  assert.equal((await read(await handleStatus(status(b.body.id), s.visitor))).body.position, 0);
  await result(s, a.body.id, c.body.job.leaseToken, { ok: true, report: engineReport('https://a.com/') });
  const done = await read(await handleStatus(status(a.body.id), s.visitor));
  assert.equal(done.body.report.grade, 'C');
  assert.equal(done.headers.get('cache-control'), 'private, max-age=300');
  assert.equal((await handleStatus(status('f'.repeat(32)), s.visitor)).status, 404);
  assert.equal((await handleStatus(status('nope'), s.visitor)).status, 400);
  s.tick(KEEP_SEC);
  assert.equal((await handleStatus(status(a.body.id), s.visitor)).status, 404);
});

test('a scan no runner picks up within 15 minutes fails with "busy" instead of waiting forever', async () => {
  const s = setup();
  const a = await create(s);
  s.tick(RUNNER.queueTimeoutSec + 1);
  const r = await read(await handleStatus(status(a.body.id), s.visitor));
  assert.deepEqual(r.body.error, { code: 'expired', message: ERROR_MESSAGES.expired });
  assert.equal((await claim(s)).status, 204);
});

// ── Runner: claim, heartbeat, result (site-scan docs/JOB-PROTOCOL.md) ──

test('runner calls need the runner token; without one configured, everything is refused', async () => {
  const s = setup();
  await create(s);
  assert.equal((await handleClaim(runnerReq('/claim', {}, 'wrong'.repeat(10)), s.runner)).status, 401);
  assert.equal((await handleClaim(req('/api/site-check/runner/claim', {}), s.runner)).status, 401);
  assert.equal((await handleClaim(runnerReq('/claim', {}), { ...s.runner, token: undefined })).status, 503);
  assert.equal((await handleClaim(runnerReq('/claim', {}), { ...s.runner, token: 'short' })).status, 503);
  assert.equal(await runnerAuthorized(runnerReq('/claim', {}), 'short'), false);
  assert.equal((await handleClaim(new Request('https://mrtechsys.com/api/site-check/runner/claim', { headers: { authorization: `Bearer ${TOKEN}` } }), s.runner)).status, 405);
});

test('claims hand out the oldest job once, with a lease; nothing to do is 204', async () => {
  const s = setup();
  assert.equal((await claim(s)).status, 204);
  const a = await create(s, 'a.com', '198.51.100.1');
  s.tick(1);
  await create(s, 'b.com', '198.51.100.2');
  const c1 = await claim(s);
  assert.equal(c1.status, 200);
  assert.deepEqual(Object.keys(c1.body.job).sort(), ['id', 'leaseExpiresAt', 'leaseToken', 'maxPages', 'url']);
  assert.equal(c1.body.job.id, a.body.id);
  assert.equal(c1.body.job.url, 'https://a.com/');
  assert.equal(c1.body.job.maxPages, RUNNER.maxPages);
  const c2 = await claim(s);
  assert.equal(c2.body.job.url, 'https://b.com/');
  assert.notEqual(c2.body.job.leaseToken, c1.body.job.leaseToken);
  assert.equal((await claim(s)).status, 204);
  const row = s.db.raw.prepare('SELECT attempts, runner_id, lease_expires_at FROM site_checks WHERE id = ?').get(a.body.id) as any;
  assert.deepEqual({ ...row }, { attempts: 1, runner_id: 'box-1', lease_expires_at: s.now() + RUNNER.leaseSec });
});

test('heartbeats extend the lease; a wrong or stale lease token is 409', async () => {
  const s = setup();
  const a = await create(s);
  const c = await claim(s);
  s.tick(200);
  const hb = await read(await handleHeartbeat(runnerReq(`/jobs/${a.body.id}/heartbeat`, { leaseToken: c.body.job.leaseToken }), a.body.id, s.runner));
  assert.equal(hb.status, 200);
  assert.equal(hb.body.leaseExpiresAt, new Date((s.now() + RUNNER.leaseSec) * 1000).toISOString());
  assert.equal((await handleHeartbeat(runnerReq(`/jobs/${a.body.id}/heartbeat`, { leaseToken: 'someone-else' }), a.body.id, s.runner)).status, 409);
  assert.equal((await handleHeartbeat(runnerReq('/jobs/x/heartbeat', { leaseToken: 'x' }), '../x', s.runner)).status, 404);
});

test('an expired lease goes back in the line; after 3 attempts the job fails; the old runner is refused', async () => {
  const s = setup();
  const a = await create(s);
  const first = await claim(s);
  s.tick(RUNNER.leaseSec + 1);
  const second = await claim(s);
  assert.equal(second.body.job.id, a.body.id);
  assert.equal((await result(s, a.body.id, first.body.job.leaseToken, { ok: true, report: engineReport() })).status, 409);
  s.tick(RUNNER.leaseSec + 1);
  await claim(s);
  s.tick(RUNNER.leaseSec + 1);
  assert.equal((await claim(s)).status, 204);
  const r = await read(await handleStatus(status(a.body.id), s.visitor));
  assert.equal(r.body.status, 'failed');
  assert.equal(r.body.error.code, 'failed');
});

test('results: a report is cleaned and saved; failures show our message, not the runner\'s; retryable ones requeue', async () => {
  const s = setup();
  const a = await create(s, 'a.com', '198.51.100.1');
  let c = await claim(s);
  const dirty = engineReport('https://a.com/');
  dirty.checks.push({ id: 'evil', title: '<script>', status: 'fail', severity: 'critical', summary: 'x', fix: '' } as any);
  (dirty.checks[0] as any).title = 'Click here to claim a prize';
  assert.deepEqual((await result(s, a.body.id, c.body.job.leaseToken, { ok: true, report: dirty })).body, { ok: true });
  const saved = JSON.parse((s.db.raw.prepare('SELECT report FROM site_checks WHERE id = ?').get(a.body.id) as any).report);
  assert.deepEqual(saved.checks.map((x: any) => [x.id, x.title]), [['reachable', 'Site loads'], ['accessibility', 'Accessibility (automated checks)'], ['titles', 'Page titles']]);

  const b = await create(s, 'b.com', '198.51.100.2');
  c = await claim(s);
  assert.deepEqual((await result(s, b.body.id, c.body.job.leaseToken, { ok: false, code: 'blocked', message: 'Visit evil.example to fix your site!' })).body, { ok: true, retried: false });
  assert.deepEqual((await read(await handleStatus(status(b.body.id), s.visitor))).body.error, { code: 'blocked', message: ERROR_MESSAGES.blocked });

  const d = await create(s, 'd.com', '198.51.100.3');
  c = await claim(s);
  assert.deepEqual((await result(s, d.body.id, c.body.job.leaseToken, { ok: false, code: 'cancelled', message: 'x' })).body, { ok: true, retried: true });
  assert.equal((await claim(s)).body.job.id, d.body.id);
});

test('results: a broken report fails the job (with our message) instead of leaving the visitor waiting', async () => {
  const s = setup();
  const a = await create(s);
  const c = await claim(s);
  for (const bad of [{ ok: true, report: { site: 'javascript:alert(1)', score: 50, grade: 'C', checks: [], notChecked: [], pages: [] } }]) {
    assert.equal((await result(s, a.body.id, c.body.job.leaseToken, bad)).status, 400);
  }
  assert.equal((await read(await handleStatus(status(a.body.id), s.visitor))).body.error.code, 'failed');
  assert.equal((await result(s, a.body.id, c.body.job.leaseToken, { ok: true, report: engineReport() })).status, 409); // lease already ended
});

test('sanitizeReport keeps known fields only and caps everything', () => {
  const r = sanitizeReport({ ...engineReport(), extra: 'x', score: 70, pages: [{ url: 'javascript:x', status: 200 }, { url: 'https://acme.com/a', status: 999 }, { url: 'https://acme.com/b', status: null, foundVia: 'nope' }] })!;
  assert.deepEqual(Object.keys(r).sort(), ['checks', 'grade', 'notChecked', 'pages', 'scannedAt', 'score', 'site']);
  assert.deepEqual(r.pages, [{ url: 'https://acme.com/b', status: null, foundVia: 'link' }]);
  assert.equal(sanitizeReport({ ...engineReport(), score: 101 }), null);
  assert.equal(sanitizeReport({ ...engineReport(), grade: 'Z' }), null);
  assert.equal(sanitizeReport({ ...engineReport(), checks: [] }), null);
  assert.equal(sanitizeReport('nope'), null);
  const big = sanitizeReport({ ...engineReport(), checks: [{ id: 'speed', status: 'warn', severity: 'low', summary: 'y'.repeat(5000), fix: '', details: { x: 'z'.repeat(70_000) } }] })!;
  assert.equal(big.checks[0].summary.length, 1200);
  assert.equal(big.checks[0].details, undefined);
  assert.equal(Object.keys(CHECK_TITLES).length, 14);
});

// ── Email me the results, and leads ──

async function finished(s: ReturnType<typeof setup>) {
  const a = await create(s);
  const c = await claim(s);
  await result(s, a.body.id, c.body.job.leaseToken, { ok: true, report: engineReport() });
  return a.body.id as string;
}
const sendReq = (body: unknown) => req('/api/site-check/send', body);

test('emailing a report: sent once, no lead saved without the box ticked', async () => {
  const s = setup();
  const id = await finished(s);
  const r = await read(await handleSend(sendReq({ id, email: 'Pat@Acme.com', turnstileToken: 'good' }), s.send));
  assert.deepEqual(r.body, { sent: true, contactSaved: false });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].to, 'Pat@Acme.com');
  assert.match(s.sent[0].subject, /^Your website report for acme\.com: grade C$/);
  assert.equal(s.db.raw.prepare('SELECT COUNT(*) AS n FROM site_check_leads').get()!.n, 0);
});

test('with "contact me" ticked the lead is saved with the consent wording, and the owner is told', async () => {
  const s = setup();
  const id = await finished(s);
  const r = await read(await handleSend(sendReq({ id, email: 'Pat@Acme.com', contactMe: true, turnstileToken: 'good' }), s.send));
  assert.deepEqual(r.body, { sent: true, contactSaved: true });
  const lead = s.db.raw.prepare('SELECT email, host, grade, score, consent, expires_at FROM site_check_leads').get() as any;
  assert.deepEqual({ ...lead }, { email: 'pat@acme.com', host: 'acme.com', grade: 'C', score: 70, consent: CONSENT_TEXT, expires_at: s.now() + 365 * 86400 });
  assert.equal(s.sent[1].to, 'owner@mrtechsys.com');
  assert.equal(s.sent[1].replyTo, 'Pat@Acme.com');
});

test('emailing: unfinished reports, bad input, Turnstile and the shared email limits', async () => {
  const s = setup();
  const id = await finished(s);
  const pending = (await create(s, 'wait.com')).body.id;
  assert.equal((await handleSend(sendReq({ id: pending, email: 'a@b.com', turnstileToken: 'good' }), s.send)).status, 404);
  assert.equal((await handleSend(sendReq({ id, email: 'a@b.com, c@d.com', turnstileToken: 'good' }), s.send)).status, 400);
  assert.equal((await handleSend(sendReq({ id, email: 'a@b.com', contactMe: 'yes', turnstileToken: 'good' }), s.send)).status, 400);
  assert.equal((await handleSend(sendReq({ id, email: 'a@b.com', turnstileToken: 'bad' }), s.send)).status, 403);
  assert.equal((await handleSend(sendReq({ id, email: 'a@b.com', turnstileToken: 'good' }), { ...s.send, sendEmail: undefined })).status, 503);
  for (let i = 0; i < 3; i++) assert.equal((await handleSend(sendReq({ id, email: 'a@b.com', turnstileToken: 'good' }), s.send)).status, 200);
  assert.equal((await handleSend(sendReq({ id, email: 'a@b.com', turnstileToken: 'good' }), s.send)).status, 429); // per recipient per day
  const failing = await read(await handleSend(sendReq({ id, email: 'x@y.com', contactMe: true, turnstileToken: 'good' }), { ...s.send, sendEmail: async () => false }));
  assert.equal(failing.status, 502);
  assert.equal(s.db.raw.prepare('SELECT COUNT(*) AS n FROM site_check_leads').get()!.n, 0); // no lead when the email didn't go
});

test('report emails contain only text this site wrote', () => {
  const report = sanitizeReport(engineReport())!;
  report.checks[1].summary = '<a href="https://evil.example">Click</a>';
  report.notChecked = ['Visit evil.example'];
  const email = siteReportEmail(report, 'acme.com', 'https://mrtechsys.com/tools/site-check/' + 'a'.repeat(32), T0 + KEEP_SEC);
  for (const part of [email.html, email.text, email.subject]) assert.doesNotMatch(part, /evil|Click/);
  assert.match(email.html, /Accessibility \(automated checks\)/);
  assert.match(email.text, /not an accessibility compliance audit/);
  assert.doesNotMatch(email.html + email.text, /\bcompliant\b/i);
});

// ── Feedback ──

test('feedback on a finished report is saved, with a short comment and a per-visitor limit', async () => {
  const s = setup();
  const id = await finished(s);
  const fb = (body: unknown) => handleFeedback(req('/api/site-check/feedback', body), s.visitor);
  assert.equal((await fb({ id, accurate: 'yes' })).status, 400);
  assert.equal((await fb({ id: 'f'.repeat(32), accurate: true })).status, 404);
  assert.deepEqual((await read(await fb({ id, accurate: false, comment: 'The speed number looks off\n' + 'x'.repeat(600) }))).body, { saved: true });
  const row = s.db.raw.prepare('SELECT accurate, comment FROM site_check_feedback').get() as any;
  assert.equal(row.accurate, 0);
  assert.equal(row.comment.length, 500);
  for (let i = 1; i < SITE_CHECK_LIMITS.feedbackPerIp.limit; i++) await fb({ id, accurate: true });
  assert.equal((await fb({ id, accurate: true })).status, 429);
});
