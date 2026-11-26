// Run: npm run test:email-check   ("Email me this report": shared/emailCheckApi.ts handleSend, shared/emailCheckEmail.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { KEEP_SEC, handleSend, resendSender } from './emailCheckApi.ts';
import type { Db, SendDeps } from './emailCheckApi.ts';
import { reportEmail } from './emailCheckEmail.ts';
import { LIMITS } from './rateLimit.ts';
import type { Report } from './domain-health/index.ts';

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
const ID = 'a'.repeat(32);
// A domain owner controls their DNS, so these strings are hostile: they must never reach an email.
const HOSTILE = 'WIN A PRIZE http://evil.example.net <script>x</script>';
const report: Report = {
  domain: 'acme.com', score: 62, grade: 'D', scannedAt: '2026-11-26T12:00:00.000Z',
  notChecked: ['Spam complaint rate'],
  checks: [
    { id: 'mx', title: 'Mail servers (MX)', status: 'pass', severity: 'none', summary: `Mail goes to ${HOSTILE}.`, fix: '' },
    { id: 'dmarc', title: 'Anti-spoofing policy (DMARC)', status: 'warn', severity: 'medium', summary: `DMARC is enforcing but reports go to ${HOSTILE}`, fix: 'Add rua.', details: { rua: HOSTILE } },
    { id: 'spf', title: 'Sender list (SPF)', status: 'fail', severity: 'critical', summary: 'No SPF record.', fix: 'Add it.', record: { host: 'acme.com', type: 'TXT', value: 'v=spf1 include:_spf.google.com ~all' } },
    { id: 'bimi', title: 'Logo in inbox (BIMI)', status: 'info', severity: 'none', summary: 'BIMI is not set up.', fix: '' },
  ],
};

type Sent = Parameters<NonNullable<SendDeps['sendEmail']>>[0];
function setup(over: Partial<SendDeps> = {}) {
  const db = testDb();
  db.raw.prepare('INSERT INTO email_checks (id, domain, selectors, report, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ID, 'acme.com', '', JSON.stringify(report), T0, T0 + KEEP_SEC);
  let clock = T0 + 60;
  const sent: Sent[] = [];
  const deps: SendDeps = {
    db,
    verifyTurnstile: async (token) => (token === 'good' ? { ok: true } : { ok: false, response: new Response('{"error":"VERIFICATION_FAILED"}', { status: 403 }) }),
    sendEmail: async (msg) => { sent.push(msg); return true; },
    ownerEmail: 'owner@mrtechsys.com',
    now: () => clock,
    ...over,
  };
  return { db, deps, sent, tick: (s: number) => { clock += s; } };
}

const post = (body: unknown, ip = '203.0.113.7') =>
  new Request('https://mrtechsys.com/api/email-check-send', { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const read = async (res: Response) => ({ status: res.status, body: await res.json() as any, headers: res.headers });
const ok = (over: Record<string, unknown> = {}) => ({ id: ID, email: 'pat@acme.com', turnstileToken: 'good', ...over });

test('bad input is refused before Turnstile, the database or any email', async () => {
  const { deps, sent } = setup({ verifyTurnstile: async () => { throw new Error('should not be called'); } });
  const err = async (body: unknown) => (await read(await handleSend(post(body), deps))).body.error;
  assert.equal(await err('nope'), 'BAD_REQUEST');
  assert.equal((await handleSend(post({ ...ok(), pad: 'x'.repeat(5000) }), deps)).status, 413);
  assert.equal(await err(ok({ id: '../etc' })), 'BAD_REQUEST');
  for (const email of ['', 'not-an-email', 'a@b.com, c@d.com', 'a@b.com;c@d.com', 'Pat <pat@acme.com>', 'a b@c.com', 42]) {
    assert.equal(await err(ok({ email })), 'INVALID_EMAIL', String(email));
  }
  assert.equal(await err(ok({ followUp: 'yes' })), 'BAD_REQUEST');
  assert.equal(sent.length, 0);
});

test('no email provider configured: 503, and no Turnstile token is spent', async () => {
  const { deps } = setup({ sendEmail: undefined, verifyTurnstile: async () => { throw new Error('should not be called'); } });
  const r = await read(await handleSend(post(ok()), deps));
  assert.equal(r.status, 503);
  assert.match(r.body.message, /download the PDF/);
});

test('a failed Turnstile check sends nothing and charges no limit', async () => {
  const { db, deps, sent } = setup();
  assert.equal((await handleSend(post(ok({ turnstileToken: 'bad' })), deps)).status, 403);
  assert.equal(sent.length, 0);
  assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM rate_counters').get() as { n: number }).n, 0);
});

test('unknown or expired reports are 404 and charge no limit', async () => {
  const { db, deps, sent, tick } = setup();
  assert.equal((await handleSend(post(ok({ id: 'b'.repeat(32) })), deps)).status, 404);
  tick(KEEP_SEC);
  assert.equal((await handleSend(post(ok()), deps)).status, 404);
  assert.equal(sent.length, 0);
  assert.equal((db.raw.prepare('SELECT COUNT(*) AS n FROM rate_counters').get() as { n: number }).n, 0);
});

test('sends the saved report to the visitor, with the mrtechsys.com link, and no owner notice by default', async () => {
  const { deps, sent } = setup();
  const r = await read(await handleSend(post(ok({ email: ' pat@acme.com ' })), deps));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { sent: true, followUp: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'pat@acme.com');
  assert.equal(sent[0].replyTo, undefined);
  assert.equal(sent[0].subject, 'Your email & domain report for acme.com: grade D');
  assert.ok(sent[0].html.includes(`https://mrtechsys.com/tools/email-check/${ID}`));
  assert.ok(sent[0].text.includes(`https://mrtechsys.com/tools/email-check/${ID}`));
});

test('the link always points at mrtechsys.com, whatever host the request came in on', async () => {
  const { deps, sent } = setup();
  const req = new Request('https://evil-preview.mrtechsys-site.pages.dev/api/email-check-send', { method: 'POST', headers: { Host: 'evil.example.net', 'CF-Connecting-IP': '203.0.113.7' }, body: JSON.stringify(ok()) });
  assert.equal((await handleSend(req, deps)).status, 200);
  assert.ok(!sent[0].html.includes('evil'));
  assert.ok(!sent[0].html.includes('pages.dev'));
});

test('nothing read from the domain\'s DNS reaches the email', async () => {
  const { deps, sent } = setup({ ownerEmail: 'owner@mrtechsys.com' });
  await handleSend(post(ok({ followUp: true })), deps);
  assert.equal(sent.length, 2);
  for (const m of sent) {
    for (const part of [m.subject, m.html, m.text]) {
      assert.ok(!part.includes('evil.example.net'), 'DNS-derived text leaked');
      assert.ok(!part.includes('WIN A PRIZE'));
      assert.ok(!part.includes('<script>'));
      assert.ok(!part.includes('_spf.google.com'), 'record values stay on the report page');
    }
  }
  // Titles and labels only, most important first.
  const visitor = sent[0].text;
  assert.ok(visitor.indexOf('Sender list (SPF): Needs fixing') < visitor.indexOf('Anti-spoofing policy (DMARC): Worth fixing'));
  assert.ok(visitor.includes('Mail servers (MX): Good'));
});

test('follow-up: the owner gets a notice that replies to the visitor; the visitor is told only if it went', async () => {
  const { deps, sent } = setup();
  const r = await read(await handleSend(post(ok({ followUp: true })), deps));
  assert.deepEqual(r.body, { sent: true, followUp: true });
  assert.equal(sent[1].to, 'owner@mrtechsys.com');
  assert.equal(sent[1].replyTo, 'pat@acme.com');
  assert.match(sent[1].subject, /^Email check follow-up: acme\.com \(grade D\)$/);
  assert.ok(sent[1].text.includes('Sender list (SPF)'));

  // No owner address configured: the report still goes, but nobody promises a follow-up.
  const noOwner = setup({ ownerEmail: undefined });
  assert.deepEqual((await read(await handleSend(post(ok({ followUp: true })), noOwner.deps))).body, { sent: true, followUp: false });
  assert.equal(noOwner.sent.length, 1);

  // The owner notice failing doesn't fail the visitor's request.
  let n = 0;
  const flaky = setup({ sendEmail: async () => { n += 1; if (n === 2) throw new Error('down'); return true; } });
  const f = await read(await handleSend(post(ok({ followUp: true })), flaky.deps));
  assert.equal(f.status, 200);
  assert.equal(f.body.followUp, false);
});

test('a provider failure is a 502 with no provider details', async () => {
  for (const sendEmail of [async () => false, async () => { throw new Error('secret provider detail'); }]) {
    const { deps } = setup({ sendEmail });
    const r = await read(await handleSend(post(ok()), deps));
    assert.equal(r.status, 502);
    assert.equal(r.body.error, 'SEND_FAILED');
    assert.ok(!JSON.stringify(r.body).includes('secret'));
  }
});

test('shares the site email limits: 3 a day to one address, 5 an hour from one IP', async () => {
  const { db, deps, sent, tick } = setup();
  for (let i = 0; i < LIMITS.perRecipient.limit; i++) assert.equal((await handleSend(post(ok(), `198.51.100.${i}`), deps)).status, 200);
  const over = await handleSend(post(ok({ email: 'PAT@acme.com' }), '198.51.100.50'), deps); // same address, any case
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.equal(sent.length, LIMITS.perRecipient.limit);
  // Addresses are counted by hash, never stored.
  const buckets = (db.raw.prepare('SELECT bucket FROM rate_counters').all() as { bucket: string }[]).map((b) => b.bucket);
  assert.ok(buckets.every((b) => !b.includes('@')));
  assert.ok(buckets.includes('email:global'));

  tick(86400);
  const ip = setup();
  for (let i = 0; i < LIMITS.perIp.limit; i++) assert.equal((await handleSend(post(ok({ email: `p${i}@acme.com` })), ip.deps)).status, 200);
  assert.equal((await handleSend(post(ok({ email: 'p9@acme.com' })), ip.deps)).status, 429);
});

test('limits fail closed', async () => {
  const { deps, sent } = setup({ consume: async () => ({ ok: false, reason: 'LIMITER_UNAVAILABLE', retryAfterSec: 60 }) });
  assert.equal((await handleSend(post(ok()), deps)).status, 503);
  assert.equal(sent.length, 0);
});

test('reportEmail escapes the domain and says when the link stops working', () => {
  const e = reportEmail({ ...report, domain: 'a<b>.com', grade: 'A', checks: [] }, 'https://mrtechsys.com/tools/email-check/x', T0 + KEEP_SEC);
  assert.ok(e.html.includes('a&lt;b&gt;.com'));
  assert.ok(!e.html.includes('a<b>.com'));
  assert.match(e.text, /Nothing urgent to fix\./);
  assert.match(e.text, /The link works until December 18, 2026\./);
});

test('resendSender: off without a key; posts one recipient with reply_to; logs refusals', async () => {
  assert.equal(resendSender(undefined, undefined, fetch), undefined);
  const calls: { url: string; body: any; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).Authorization) });
    return new Response('{"message":"bad"}', { status: calls.length === 1 ? 200 : 422 });
  }) as unknown as typeof fetch;
  const send = resendSender('re_test', 'reports@mrtechsys.com', f)!;
  assert.equal(await send({ to: 'pat@acme.com', subject: 's', html: 'h', text: 't', replyTo: 'r@acme.com' }), true);
  assert.deepEqual(calls[0].body, { from: 'MrTechSys <reports@mrtechsys.com>', to: ['pat@acme.com'], subject: 's', html: 'h', text: 't', reply_to: 'r@acme.com' });
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].auth, 'Bearer re_test');
  const origError = console.error;
  console.error = () => {};
  try { assert.equal(await send({ to: 'pat@acme.com', subject: 's', html: 'h', text: 't' }), false); } finally { console.error = origError; }
  assert.equal('reply_to' in calls[1].body, false);
});
