// shared/emailCheckEmail.ts
/**
 * The two emails "Email me this report" can send (shared/emailCheckApi.ts handleSend):
 *  - reportEmail: to the visitor. A summary and a link to the full report on mrtechsys.com.
 *  - followUpEmail: to the site owner, only when the visitor ticked "have MrTechSys follow up".
 *
 * Anyone can ask for a report about any public domain to be sent to an address they type, so these emails carry only
 * text this site wrote: the domain (validated by normalizeDomain), the grade and score, each check's fixed title and a
 * status label. Nothing read from the domain's DNS or registry (record values, mail server names, report addresses)
 * goes into an email, so a domain owner can't use our sender to deliver their own words. The full details, fixes and
 * PDF are on the report page. Everything is still HTML-escaped.
 */

import type { Report } from './domain-health/types.ts';
import { escapeHtml } from './emailSafety.ts';
import { STATUS_LABEL, fixCountLine, reportSections } from './reportSections.ts';

export interface Email { subject: string; html: string; text: string }

const STATUS_COLOR: Record<string, string> = { fail: '#F87171', warn: '#FBBF24', error: '#94A3B8', pass: '#34D399', info: '#94A3B8' };
const GRADE_COLOR: Record<string, string> = { A: '#34D399', B: '#BEF264', C: '#FBBF24', D: '#FB923C', F: '#F87171' };

const day = (sec: number) => new Date(sec * 1000).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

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

/** The visitor's copy: grade, what to fix (titles only) and the link. `expiresAt` is in seconds. */
export function reportEmail(report: Report, link: string, expiresAt: number): Email {
  const sections = reportSections(report);
  const fix = sections.find((s) => s.key === 'fix')?.checks ?? [];
  const other = sections.filter((s) => s.key !== 'fix').flatMap((s) => s.checks);
  const domain = escapeHtml(report.domain);
  const grade = escapeHtml(report.grade);
  const until = day(expiresAt);

  const row = (c: Report['checks'][number]) => `
    <tr><td style="padding:6px 0;font-size:13px;color:#E2E8F0;">${escapeHtml(c.title)}</td>
        <td style="padding:6px 0;font-size:12px;font-family:monospace;text-align:right;color:${STATUS_COLOR[c.status] ?? '#94A3B8'};">${escapeHtml(STATUS_LABEL[c.status] ?? c.status)}</td></tr>`;

  const html = shell(`
  <span style="font-family:monospace;font-size:11px;color:#D4AF37;letter-spacing:1.5px;text-transform:uppercase;font-weight:bold;">MrTechSys · Email &amp; domain check</span>
  <h1 style="color:#fff;font-size:22px;margin:8px 0 4px;font-weight:800;">Your report for ${domain}</h1>
  <p style="margin:16px 0;"><span style="font-size:40px;font-weight:800;color:${GRADE_COLOR[report.grade] ?? '#fff'};">${grade}</span>
     <span style="font-size:14px;color:#94A3B8;margin-left:10px;">Score ${Number(report.score) || 0} / 100 · ${escapeHtml(fixCountLine(report))}</span></p>
  ${fix.length ? `<h2 style="font-size:12px;font-family:monospace;text-transform:uppercase;letter-spacing:1px;color:#64748B;margin:20px 0 4px;">Fix these first</h2>
  <table style="width:100%;border-collapse:collapse;">${fix.map(row).join('')}</table>` : ''}
  ${other.length ? `<h2 style="font-size:12px;font-family:monospace;text-transform:uppercase;letter-spacing:1px;color:#64748B;margin:20px 0 4px;">Everything else</h2>
  <table style="width:100%;border-collapse:collapse;">${other.map(row).join('')}</table>` : ''}
  <div style="text-align:center;margin:28px 0 8px;">
    <a href="${escapeHtml(link)}" style="display:inline-block;background:linear-gradient(135deg,#D4AF37,#EAB308);color:#07090E;font-weight:bold;font-family:monospace;font-size:12px;text-decoration:none;padding:14px 28px;border-radius:8px;text-transform:uppercase;letter-spacing:1px;">See the fixes and download the PDF</a>
  </div>
  <p style="font-size:12px;color:#64748B;text-align:center;margin:0;">The report page has the exact DNS records to add. The link works until ${until}.</p>
  <p style="font-size:12px;color:#64748B;line-height:1.6;margin-top:20px;">You're getting this because someone asked mrtechsys.com to email this report to this address. We don't add you to any list. If it wasn't you, you can ignore it.</p>`);

  const text = [
    `Your email & domain report for ${report.domain}`,
    '',
    `Grade ${report.grade} · score ${Number(report.score) || 0} / 100 · ${fixCountLine(report)}`,
    ...(fix.length ? ['', 'Fix these first:', ...fix.map((c) => `- ${c.title}: ${STATUS_LABEL[c.status]}`)] : []),
    ...(other.length ? ['', 'Everything else:', ...other.map((c) => `- ${c.title}: ${STATUS_LABEL[c.status] ?? c.status}`)] : []),
    '',
    `See the fixes and download the PDF: ${link}`,
    `The link works until ${until}.`,
    '',
    "You're getting this because someone asked mrtechsys.com to email this report to this address. We don't add you to any list. If it wasn't you, you can ignore it.",
  ].join('\n');

  return { subject: `Your email & domain report for ${report.domain}: grade ${report.grade}`, html, text };
}

/** To the owner: a visitor asked to be contacted about their report. Reply goes straight to the visitor. */
export function followUpEmail(report: Report, link: string, visitor: string): Email {
  const fix = reportSections(report).find((s) => s.key === 'fix')?.checks ?? [];
  const html = shell(`
  <span style="font-family:monospace;font-size:11px;color:#D4AF37;letter-spacing:1.5px;text-transform:uppercase;font-weight:bold;">Email check · follow-up requested</span>
  <h2 style="color:#fff;font-size:20px;margin:8px 0 12px;">${escapeHtml(visitor)} wants help with ${escapeHtml(report.domain)}</h2>
  <div style="background:#121824;border-left:3px solid #D4AF37;padding:14px 18px;margin:16px 0;border-radius:0 8px 8px 0;font-size:12px;font-family:monospace;color:#94A3B8;">
    <div>EMAIL: <span style="color:#D4AF37;">${escapeHtml(visitor)}</span></div>
    <div style="margin-top:4px;">DOMAIN: <span style="color:#fff;">${escapeHtml(report.domain)}</span></div>
    <div style="margin-top:4px;">GRADE: <span style="color:#fff;font-weight:bold;">${escapeHtml(report.grade)} (${Number(report.score) || 0} / 100)</span></div>
    <div style="margin-top:4px;">TO FIX: <span style="color:#fff;">${fix.length ? fix.map((c) => escapeHtml(c.title)).join(', ') : 'nothing urgent'}</span></div>
  </div>
  <p style="font-size:13px;color:#CBD5E1;">Report: <a href="${escapeHtml(link)}" style="color:#D4AF37;">${escapeHtml(link)}</a></p>
  <p style="font-size:12px;color:#64748B;">They ticked "have MrTechSys follow up". Reply to this email to reach them. The address isn't stored anywhere else.</p>`);
  const text = [
    `${visitor} asked MrTechSys to follow up about ${report.domain}.`,
    `Grade ${report.grade} (${Number(report.score) || 0} / 100). To fix: ${fix.length ? fix.map((c) => c.title).join(', ') : 'nothing urgent'}.`,
    `Report: ${link}`,
    'Reply to this email to reach them.',
  ].join('\n');
  return { subject: `Email check follow-up: ${report.domain} (grade ${report.grade})`, html, text };
}
