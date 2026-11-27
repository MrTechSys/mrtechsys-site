// shared/site-check/report.ts
/**
 * Reports come from the scan runner, a separate machine. A leaked runner token would let someone post anything, so a
 * posted report is rebuilt here from known fields only, with every string length-capped and every number checked,
 * before it is stored or shown. The page renders it as text (React escapes it); emails don't use its text at all,
 * only the check ids, mapped to titles this site wrote (CHECK_TITLES).
 */

export type Status = 'pass' | 'warn' | 'fail' | 'info' | 'error';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'none';

export interface SiteCheckResult { id: string; title: string; status: Status; severity: Severity; summary: string; fix: string; details?: Record<string, unknown> }
export interface SiteReport {
  site: string; score: number; grade: 'A' | 'B' | 'C' | 'D' | 'F';
  checks: SiteCheckResult[]; notChecked: string[];
  pages: { url: string; status: number | null; foundVia: 'start' | 'link' | 'sitemap' }[];
  scannedAt: string;
}

/** The checks the scanner runs (site-scan src/analyze.ts), in report order, with this site's own titles. */
export const CHECK_TITLES: Readonly<Record<string, string>> = Object.freeze({
  reachable: 'Site loads',
  https: 'Secure connection (HTTPS)',
  'broken-pages': 'Broken pages',
  'broken-resources': 'Missing images, scripts and styles',
  'script-errors': 'Script errors',
  accessibility: 'Accessibility (automated checks)',
  mobile: 'Phone-friendly layout',
  titles: 'Page titles',
  descriptions: 'Search result descriptions',
  headings: 'Main headings (H1)',
  indexing: 'Showing up on Google',
  speed: 'Loading speed',
  'layout-shift': 'Page jumping while loading',
  'page-weight': 'Page size',
});

const STATUSES = new Set(['pass', 'warn', 'fail', 'info', 'error']);
const SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'none']);
const GRADES = new Set(['A', 'B', 'C', 'D', 'F']);
const FOUND_VIA = new Set(['start', 'link', 'sitemap']);
export const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_DETAILS_BYTES = 64 * 1024;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max) : '');
const httpUrl = (v: unknown) => { try { const u = new URL(String(v)); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href.slice(0, 2000) : null; } catch { return null; } };

/** A posted report → a clean report, or null if it isn't one. */
export function sanitizeReport(raw: unknown): SiteReport | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const site = httpUrl(r.site);
  const score = Number(r.score);
  if (!site || !Number.isInteger(score) || score < 0 || score > 100 || !GRADES.has(String(r.grade))) return null;
  if (!Array.isArray(r.checks) || r.checks.length > 40 || !Array.isArray(r.notChecked) || !Array.isArray(r.pages)) return null;
  const checks: SiteCheckResult[] = [];
  const ids = new Set<string>();
  for (const c of r.checks as Record<string, unknown>[]) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !(c.id in CHECK_TITLES) || ids.has(c.id)) continue; // unknown checks are dropped
    if (!STATUSES.has(String(c.status)) || !SEVERITIES.has(String(c.severity))) continue;
    ids.add(c.id);
    const check: SiteCheckResult = { id: c.id, title: CHECK_TITLES[c.id], status: c.status as Status, severity: c.severity as Severity, summary: text(c.summary, 1200), fix: text(c.fix, 800) };
    if (c.details && typeof c.details === 'object' && !Array.isArray(c.details)) {
      const json = JSON.stringify(c.details);
      if (json.length <= MAX_DETAILS_BYTES) check.details = JSON.parse(json) as Record<string, unknown>;
    }
    checks.push(check);
  }
  if (!checks.length) return null;
  const pages = (r.pages as Record<string, unknown>[]).slice(0, 60).flatMap((p) => {
    const url = p && typeof p === 'object' ? httpUrl(p.url) : null;
    if (!url) return [];
    const status = p.status === null ? null : Number(p.status);
    if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599)) return [];
    return [{ url, status, foundVia: (FOUND_VIA.has(String(p.foundVia)) ? p.foundVia : 'link') as SiteReport['pages'][number]['foundVia'] }];
  });
  const scannedAt = new Date(String(r.scannedAt));
  return {
    site, score, grade: r.grade as SiteReport['grade'], checks,
    notChecked: (r.notChecked as unknown[]).slice(0, 20).map((n) => text(n, 600)).filter(Boolean),
    pages,
    scannedAt: Number.isNaN(scannedAt.getTime()) ? new Date(0).toISOString() : scannedAt.toISOString(),
  };
}
