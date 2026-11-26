// shared/reportSections.ts
/**
 * How an email & domain check report is grouped for people: what to fix (most important first), what couldn't be
 * checked, what's fine, and the optional extras. One definition for the page (src/pages/EmailCheckPage.jsx), the PDF
 * (src/lib/emailCheckPdf.js) and the report email (shared/emailCheckEmail.ts), so all three always agree.
 */

import type { CheckResult, CheckStatus, Report } from './domain-health/types.ts';

export const STATUS_LABEL: Record<CheckStatus, string> = {
  fail: 'Needs fixing',
  warn: 'Worth fixing',
  error: "Couldn't check",
  pass: 'Good',
  info: 'Good to know',
};

const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3, none: 4 } as const;

export interface ReportSection { key: 'fix' | 'error' | 'good' | 'extra'; title: string; checks: CheckResult[] }

export function reportSections(report: Pick<Report, 'checks'>): ReportSection[] {
  const of = (...statuses: CheckStatus[]) => report.checks.filter((c) => statuses.includes(c.status));
  const fix = of('fail', 'warn').sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 4) - (SEVERITY_ORDER[b.severity] ?? 4));
  return [
    { key: 'fix' as const, title: 'Fix these first', checks: fix },
    { key: 'error' as const, title: "Couldn't check right now", checks: of('error') },
    { key: 'good' as const, title: 'Looking good', checks: of('pass') },
    { key: 'extra' as const, title: 'Optional extras', checks: of('info') },
  ].filter((s) => s.checks.length > 0);
}

/** "Nothing urgent to fix." or "3 things to fix, most important first." */
export function fixCountLine(report: Pick<Report, 'checks'>): string {
  const n = report.checks.filter((c) => c.status === 'fail' || c.status === 'warn').length;
  return n === 0 ? 'Nothing urgent to fix.' : `${n} thing${n === 1 ? '' : 's'} to fix, most important first.`;
}

export const SITE_ORIGIN = 'https://mrtechsys.com';
export const reportUrl = (id: string) => `${SITE_ORIGIN}/tools/email-check/${id}`;
