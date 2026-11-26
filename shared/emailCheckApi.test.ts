// Run: npm run test:email-check   (Node 22.18+; uses the built-in node:sqlite with the real migrations)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { KEEP_SEC, REUSE_SEC, SCAN_LIMITS, handleRead, handleScan, withBootstrapCache } from './emailCheckApi.ts';
import type { ApiDeps, Db } from './emailCheckApi.ts';
import type { Report } from './domain-health/index.ts';

/** A D1-shaped wrapper over SQLite, loaded with the site's real migrations. */
function testDb(): Db & { raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  for (const f of ['0002_rate_counters.sql', '0003_email_checks.sql']) raw.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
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
const report = (domain: string): Report => ({ domain, score: 90, grade: 'A', checks: [], notChecked: [], scannedAt: '2026-11-26T12:00:00.000Z' });

function setup(over: Partial<ApiDeps> = {}) {
  const db = testDb();
  let clock = T0;
  let n = 0;
  const scans: { domain: string; selectors: string[] }[] = [];
  const deps: ApiDeps = {
    db,
    verifyTurnstile: async (token) => (token === 'good' ? { ok: true } : { ok: false, response: new Response('{"error":"VERIFICATION_FAILED"}', { status: 403 }) }),
    scan: async (domain, selectors) => { scans.push({ domain, selectors }); return report(domain); },
    now: () => clock,
    randomId: () => (++n).toString(16).padStart(32, '0'),
    ...over,
  };
  return { db, deps, scans, tick: (sec: number) => { clock += sec; } };
}

const post = (body: unknown, ip = '203.0.113.7') =>
  new Request('https://mrtechsys.com/api/email-check', { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = (id: string) => new Request(`https://mrtechsys.com/api/email-check?id=${id}`);
const read = async (res: Response) => ({ status: res.status, body: await res.json() as any, headers: res.headers });

test('rejects bad input before Turnstile or any scan', async () => {
  const { deps, scans } = setup({ verifyTurnstile: async () => { throw new Error('should not be called'); } });
  assert.equal((await handleScan(post('not json'), deps)).status, 400);
  assert.equal((await handleScan(post('null'), deps)).status, 400);
  assert.equal((await handleScan(post({ domain: 'x'.repeat(5000) + '.com' }), deps)).status, 413);
  assert.equal((await read(await handleScan(post({ domain: 'localhost' }), deps))).body.error, 'INVALID_DOMAIN');
  assert.equal((await read(await handleScan(post({ domain: '10.0.0.1' }), deps))).body.error, 'INVALID_DOMAIN');
  assert.equal((await read(await handleScan(post({ domain: 'acme.com', dkimSelector: '../x' }), deps))).body.error, 'INVALID_SELECTOR');
  assert.equal(scans.length, 0);
});

test('a failed Turnstile check stops the request', async () => {
  const { deps, scans } = setup();
  assert.equal((await handleScan(post({ domain: 'acme.com', turnstileToken: 'bad' }), deps)).status, 403);
  assert.equal(scans.length, 0);
});

test('a scan is saved and its share link reads it back', async () => {
  const { deps, scans } = setup();
  const r = await read(await handleScan(post({ domain: 'https://www.Acme.com/', dkimSelector: 'Corp2024', turnstileToken: 'good' }), deps));
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(scans, [{ domain: 'acme.com', selectors: ['corp2024'] }]);
  assert.match(r.body.id, /^[0-9a-f]{32}$/);
  const g = await read(await handleRead(get(r.body.id), deps));
  assert.equal(g.status, 200);
  assert.deepEqual(g.body.report, report('acme.com'));
});

test('the same domain within 10 minutes reuses the report and charges no limit', async () => {
  const { db, deps, scans, tick } = setup();
  const first = await read(await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), deps));
  tick(REUSE_SEC - 1);
  const again = await read(await handleScan(post({ domain: 'ACME.com', turnstileToken: 'good' }), deps));
  assert.equal(again.body.reused, true);
  assert.equal(again.body.id, first.body.id);
  assert.equal(scans.length, 1);
  const counted = db.raw.prepare("SELECT count FROM rate_counters WHERE bucket = 'emailcheck:global'").get() as { count: number };
  assert.equal(counted.count, 1);
  // A different selector is a different scan; so is the same domain after the window.
  await handleScan(post({ domain: 'acme.com', dkimSelector: 'k9', turnstileToken: 'good' }), deps);
  tick(2);
  await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), deps);
  assert.equal(scans.length, 3);
});

test('per-IP limit: 10 fresh scans an hour', async () => {
  const { deps, tick } = setup();
  for (let i = 0; i < SCAN_LIMITS.perIp.limit; i++) assert.equal((await handleScan(post({ domain: `d${i}.com`, turnstileToken: 'good' }), deps)).status, 200);
  const over = await read(await handleScan(post({ domain: 'one-more.com', turnstileToken: 'good' }), deps));
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.equal((await handleScan(post({ domain: 'other-ip.com', turnstileToken: 'good' }, '198.51.100.9'), deps)).status, 200);
  tick(3600);
  assert.equal((await handleScan(post({ domain: 'next-hour.com', turnstileToken: 'good' }), deps)).status, 200);
});

test('site-wide limit: 80 fresh scans an hour across all visitors', async () => {
  const { deps } = setup();
  for (let i = 0; i < SCAN_LIMITS.global.limit; i++) {
    const res = await handleScan(post({ domain: `g${i}.com`, turnstileToken: 'good' }, `192.0.2.${i % 200}`), deps);
    assert.equal(res.status, 200, `scan ${i}`);
  }
  assert.equal((await handleScan(post({ domain: 'late.com', turnstileToken: 'good' }, '198.51.100.200'), deps)).status, 429);
});

test('limits fail closed when the counters cannot be written', async () => {
  const { deps, scans } = setup({ consume: async () => ({ ok: false, reason: 'LIMITER_UNAVAILABLE', retryAfterSec: 60 }) });
  assert.equal((await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), deps)).status, 503);
  assert.equal(scans.length, 0);
});

test('a scan that throws is a 502 and saves nothing', async () => {
  const { db, deps } = setup({ scan: async () => { throw new Error('boom'); } });
  assert.equal((await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), deps)).status, 502);
  assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM email_checks').get() as { n: number }).n, 0);
});

test('no database: 503 for both routes', async () => {
  const { deps } = setup();
  assert.equal((await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), { ...deps, db: undefined })).status, 503);
  assert.equal((await handleRead(get('0'.repeat(32)), { ...deps, db: undefined })).status, 503);
});

test('reports expire after 30 days and old rows are cleaned up', async () => {
  const { db, deps, tick } = setup();
  const r = await read(await handleScan(post({ domain: 'acme.com', turnstileToken: 'good' }), deps));
  assert.equal((await handleRead(get('f'.repeat(32)), deps)).status, 404);
  assert.equal((await handleRead(get('nope'), deps)).status, 400);
  tick(KEEP_SEC);
  assert.equal((await handleRead(get(r.body.id), deps)).status, 404);
  await handleScan(post({ domain: 'fresh.com', turnstileToken: 'good' }, '198.51.100.1'), deps);
  assert.deepEqual(db.raw.prepare('SELECT domain FROM email_checks').all().map((x: any) => x.domain), ['fresh.com']);
});

test('only the IANA bootstrap file goes through the edge cache', async () => {
  const store = new Map<string, Response>();
  const cache = { match: async (u: string) => store.get(u)?.clone(), put: async (u: string, r: Response) => { store.set(u, r); } } as unknown as Cache;
  let calls = 0;
  const f = (async () => { calls++; return new Response('{"services":[]}', { status: 200 }); }) as unknown as typeof fetch;
  const cached = withBootstrapCache(f, cache);
  await cached('https://data.iana.org/rdap/dns.json');
  const second = await cached('https://data.iana.org/rdap/dns.json');
  assert.deepEqual(await second.json(), { services: [] });
  assert.equal(calls, 1);
  await cached('https://api.certspotter.com/v1/issuances?domain=a.com');
  await cached('https://api.certspotter.com/v1/issuances?domain=a.com');
  assert.equal(calls, 3);
});
