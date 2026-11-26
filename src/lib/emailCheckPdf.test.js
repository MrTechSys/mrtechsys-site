// Run: npm run test:email-check   (uses jsPDF's Node build; the page uses the browser build of the same version)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsPDF } from 'jspdf';
import { buildReportPdf, pdfFileName, pdfText } from './emailCheckPdf.js';

const check = (id, status, severity, extra = {}) => ({ id, title: `Check ${id}`, status, severity, summary: `Summary for ${id}.`, fix: status === 'pass' ? '' : `Fix ${id}.`, ...extra });
const report = {
  domain: 'acme.com', score: 62, grade: 'D', scannedAt: '2026-11-26T12:00:00.000Z',
  notChecked: ['Spam complaint rate (only visible in Google Postmaster Tools)'],
  checks: [
    check('mx', 'pass', 'none'),
    check('dmarc', 'warn', 'medium'),
    check('spf', 'fail', 'critical', { record: { host: 'acme.com', type: 'TXT', value: 'v=spf1 include:_spf.google.com ~all' } }),
    check('dkim', 'error', 'none'),
    check('bimi', 'info', 'none', { fix: '' }),
  ],
};

const textOf = (doc) => doc.output();
// jsPDF writes each line as "(...) Tj"; check the shown text, in order.
const shown = (doc) => [...textOf(doc).matchAll(/\((.*?)\) Tj/g)].map((m) => m[1]).join('\n');

test('a one-page report with everything the page shows, in the same order', () => {
  const doc = buildReportPdf(jsPDF, report, { shareUrl: 'https://mrtechsys.com/tools/email-check/abc', compress: false });
  assert.equal(doc.getNumberOfPages(), 1);
  const t = shown(doc);
  for (const s of ['acme.com', 'D', 'Score 62 / 100', 'checked Nov 26, 2026, 12:00 UTC', '2 things to fix, most important first.',
    'FIX THESE FIRST', "COULDN'T CHECK RIGHT NOW", 'LOOKING GOOD', 'OPTIONAL EXTRAS', 'NEEDS FIXING', 'v=spf1 include:_spf.google.com ~all',
    'host: acme.com', 'Fix spf.', 'https://mrtechsys.com/tools/email-check/abc', "WHAT THIS CHECK CAN'T SEE", 'Page 1 of 1']) {
    assert.ok(t.includes(s), `missing: ${s}`);
  }
  // Most important first: the critical SPF failure before the medium DMARC warning, and fixes before passes.
  assert.ok(t.indexOf('Check spf') < t.indexOf('Check dmarc'));
  assert.ok(t.indexOf('Check dmarc') < t.indexOf('Check mx'));
});

test('without a saved link the PDF leaves the link out', () => {
  const t = shown(buildReportPdf(jsPDF, report, { compress: false }));
  assert.ok(!t.includes('Online report'));
});

test('long reports flow onto more pages, each with a footer', () => {
  const many = { ...report, checks: Array.from({ length: 30 }, (_, i) => check(`c${i}`, 'fail', 'high', { summary: 'A long explanation. '.repeat(20) })) };
  const doc = buildReportPdf(jsPDF, many, { compress: false });
  const pages = doc.getNumberOfPages();
  assert.ok(pages > 2, `expected several pages, got ${pages}`);
  const t = shown(doc);
  for (let i = 1; i <= pages; i += 1) assert.ok(t.includes(`Page ${i} of ${pages}`));
});

test('characters the PDF fonts lack are swapped, not garbled', () => {
  assert.equal(pdfText('Google Admin console → Apps → Gmail'), 'Google Admin console -> Apps -> Gmail');
  assert.equal(pdfText('it’s “quoted” — ok… ≤10'), 'it\'s "quoted" - ok... <=10');
  assert.equal(pdfText('naïve · café'), 'naïve · café');
  assert.equal(pdfText('emoji 🔒 and 中文'), 'emoji ?? and ??');
  const t = shown(buildReportPdf(jsPDF, { ...report, checks: [check('dkim', 'fail', 'high', { fix: 'Turn on DKIM in Admin → Gmail' })] }, { compress: false }));
  assert.ok(t.includes('Admin -> Gmail'));
});

test('the compressed PDF is a valid, small file', () => {
  const bytes = buildReportPdf(jsPDF, report).output('arraybuffer');
  const head = new TextDecoder().decode(bytes.slice(0, 8));
  assert.match(head, /^%PDF-1\.\d/);
  assert.ok(bytes.byteLength < 30_000, `${bytes.byteLength} bytes`);
});

test('file name is safe and dated', () => {
  assert.equal(pdfFileName(report), 'email-check-acme.com-2026-11-26.pdf');
  assert.equal(pdfFileName({ domain: 'a/b', scannedAt: '' }), 'email-check-a_b-report.pdf');
});
