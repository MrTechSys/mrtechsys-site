// shared/siteCheckEmail.ts
/**
 * The website check's two emails (shared/siteCheckApi.ts handleSend):
 *  - siteReportEmail: to the visitor. Grade, what to fix (check titles only) and the link to the full report.
 *  - siteLeadEmail: to the owner, only when the visitor ticked "MrTechSys can contact me".
 *
 * Anyone can ask for a report about any public site to be sent to an address they type, so these emails carry only
 * text this site wrote: the site's host name (validated by normalizeTarget), the grade and score, the titles in
 * CHECK_TITLES (looked up by check id, never taken from the report) and status labels. Nothing the scanned site
 * controls (page titles, error text, addresses) goes into an email. Everything is still HTML-escaped.
 */

import type { Email } from './emailCheckEmail.ts';
import { escapeHtml } from './emailSafety.ts';
import { STATUS_LABEL, fixCountLine, reportSections } from './reportSections.ts';
import { CHECK_TITLES } from './site-check/report.ts';
import type { SiteReport } from './site-check/report.ts';

const STATUS_COLOR: Record<string, string> = { fail: '#F87171', warn: '#FBBF24', error: '#94A3B8', pass: '#34D399', info: '#94A3B8' };
const GRADE_COLOR: Record<string, string> = { A: '#34D399', B: '#BEF264', C: '#FBBF24', D: '#FB923C', F: '#F87171' };
const GRADES = new Set(['A', 'B', 'C', 'D', 'F']);
const day = (sec: number) => new Date(sec * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

/** Only checks this site knows, with this site's titles. */
function known(report: SiteReport) {
  return { checks: report.checks.filter((c) => c.id in CHECK_TITLES).map((c) => ({ ...c, title: CHECK_TITLES[c.id], summary: '', fix: '' })) };
}

function shell(inner: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:20px;background:#07090E;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#E2E8F0;">
<table style="max-width:620px;margin:0 auto;background:#0B0F17;border-radius:12px;border:1px solid rgba(212,175,55,0.35);padding:28px;">
<tr><td>${inner}
  <div style="margin-top:28px;text-align:center;border-top:1px solid rgba(255,255,255,0.06);padding-top:16px;">
    <p style="font-size:11px;color:#64748B;font-family:monospace;margin:0;">MrTechSys · Texas-Rooted Simplicity · Free First, Scale Smart</p>
  </div>
</td></tr></table>
</body></html>`;
}

export function siteReportEmail(report: SiteReport, host: string, link: string, expiresAt: number): Email {
  const sections = reportSections(known(report));
  const fix = sections.find((s) => s.key === 'fix')?.checks ?? [];
  const other = sections.filter((s) => s.key !== 'fix').flatMap((s) => s.checks);
  const grade = GRADES.has(report.grade) ? report.grade : '?';
  const score = Number(report.score) || 0;
  const until = day(expiresAt);
  const row = (c: (typeof fix)[number]) => `
    <tr><td style="padding:6px 0;font-size:13px;color:#E2E8F0;">${escapeHtml(c.title)}</td>
        <td style="padding:6px 0;font-size:12px;font-family:monospace;text-align:right;color:${STATUS_COLOR[c.status] ?? '#94A3B8'};">${escapeHtml(STATUS_LABEL[c.status] ?? c.status)}</td></tr>`;

  const html = shell(`
  <span style="font-family:monospace;font-size:11px;color:#D4AF37;letter-spacing:1.5px;text-transform:uppercase;font-weight:bold;">MrTechSys · Website check (beta)</span>
  <h1 style="color:#fff;font-size:22px;margin:8px 0 4px;font-weight:800;">Your website report for ${escapeHtml(host)}</h1>
  <p style="margin:16px 0;"><span style="font-size:40px;font-weight:800;color:${GRADE_COLOR[grade] ?? '#fff'};">${grade}</span>
     <span style="font-size:14px;color:#94A3B8;margin-left:10px;">Score ${score} / 100 · ${escapeHtml(fixCountLine(known(report)))}</span></p>
  ${fix.length ? `<h2 style="font-size:12px;font-family:monospace;text-transform:uppercase;letter-spacing:1px;color:#64748B;margin:20px 0 4px;">Fix these first</h2>
  <table style="width:100%;border-collapse:collapse;">${fix.map(row).join('')}</table>` : ''}
  ${other.length ? `<h2 style="font-size:12px;font-family:monospace;text-transform:uppercase;letter-spacing:1px;color:#64748B;margin:20px 0 4px;">Everything else</h2>
  <table style="width:100%;border-collapse:collapse;">${other.map(row).join('')}</table>` : ''}
  <div style="text-align:center;margin:28px 0 8px;">
    <a href="${escapeHtml(link)}" style="display:inline-block;background:linear-gradient(135deg,#D4AF37,#EAB308);color:#07090E;font-weight:bold;font-family:monospace;font-size:12px;text-decoration:none;padding:14px 28px;border-radius:8px;text-transform:uppercase;letter-spacing:1px;">See the full report</a>
  </div>
  <p style="font-size:12px;color:#64748B;text-align:center;margin:0;">The report page lists each problem, the pages it's on and how to fix it. The link works until ${until}.</p>
  <p style="font-size:12px;color:#64748B;line-height:1.6;margin-top:20px;">Automated checks find only some problems; this is not an accessibility compliance audit.</p>
  <p style="font-size:12px;color:#64748B;line-height:1.6;">You're getting this because someone asked mrtechsys.com to email this report to this address. If it wasn't you, you can ignore it.</p>`);

  const text = [
    `Your website report for ${host}`,
    '',
    `Grade ${grade} · score ${score} / 100 · ${fixCountLine(known(report))}`,
    ...(fix.length ? ['', 'Fix these first:', ...fix.map((c) => `- ${c.title}: ${STATUS_LABEL[c.status] ?? c.status}`)] : []),
    ...(other.length ? ['', 'Everything else:', ...other.map((c) => `- ${c.title}: ${STATUS_LABEL[c.status] ?? c.status}`)] : []),
    '',
    `See the full report: ${link}`,
    `The link works until ${until}.`,
    '',
    'Automated checks find only some problems; this is not an accessibility compliance audit.',
    "You're getting this because someone asked mrtechsys.com to email this report to this address. If it wasn't you, you can ignore it.",
  ].join('\n');

  return { subject: `Your website report for ${host}: grade ${grade}`, html, text };
}

/** To the owner: a visitor asked to be contacted. Reply goes straight to them. */
export function siteLeadEmail(report: SiteReport, host: string, link: string, visitor: string): Email {
  const fix = reportSections(known(report)).find((s) => s.key === 'fix')?.checks ?? [];
  const grade = GRADES.has(report.grade) ? report.grade : '?';
  const score = Number(report.score) || 0;
  const toFix = fix.length ? fix.map((c) => c.title).join(', ') : 'nothing urgent';
  const html = shell(`
  <span style="font-family:monospace;font-size:11px;color:#D4AF37;letter-spacing:1.5px;text-transform:uppercase;font-weight:bold;">Website check · new lead</span>
  <h2 style="color:#fff;font-size:20px;margin:8px 0 12px;">${escapeHtml(visitor)} wants help with ${escapeHtml(host)}</h2>
  <div style="background:#121824;border-left:3px solid #D4AF37;padding:14px 18px;margin:16px 0;border-radius:0 8px 8px 0;font-size:12px;font-family:monospace;color:#94A3B8;">
    <div>EMAIL: <span style="color:#D4AF37;">${escapeHtml(visitor)}</span></div>
    <div style="margin-top:4px;">SITE: <span style="color:#fff;">${escapeHtml(host)}</span></div>
    <div style="margin-top:4px;">GRADE: <span style="color:#fff;font-weight:bold;">${grade} (${score} / 100)</span></div>
    <div style="margin-top:4px;">TO FIX: <span style="color:#fff;">${escapeHtml(toFix)}</span></div>
  </div>
  <p style="font-size:13px;color:#CBD5E1;">Report: <a href="${escapeHtml(link)}" style="color:#D4AF37;">${escapeHtml(link)}</a></p>
  <p style="font-size:12px;color:#64748B;">They ticked "MrTechSys can contact me". Saved in site_check_leads for 12 months. Reply to this email to reach them.</p>`);
  const text = [
    `${visitor} asked MrTechSys to contact them about ${host}.`,
    `Grade ${grade} (${score} / 100). To fix: ${toFix}.`,
    `Report: ${link}`,
    'Reply to this email to reach them.',
  ].join('\n');
  return { subject: `Website check lead: ${host} (grade ${grade})`, html, text };
}
