// src/lib/emailCheckPdf.js
// The email & domain check report as a printable PDF, built in the browser with jsPDF (the page loads both only when
// someone clicks "Download PDF"). Real text, not a screenshot: it can be searched, copied and read by screen readers.
// Same grouping as the page and the email (shared/reportSections.ts).

import { STATUS_LABEL, fixCountLine, reportSections } from '../../shared/reportSections.ts';

const PAGE = { w: 612, h: 792, margin: 54 }; // US Letter, points
const INK = [15, 23, 42];
const MUTED = [100, 116, 139];
const GOLD = [180, 140, 20];
const STATUS_RGB = { fail: [220, 38, 38], warn: [217, 119, 6], error: [100, 116, 139], pass: [5, 150, 105], info: [100, 116, 139] };
const GRADE_RGB = { A: [5, 150, 105], B: [101, 163, 13], C: [217, 119, 6], D: [234, 88, 12], F: [220, 38, 38] };

// jsPDF's built-in fonts only cover Windows-1252. Swap the few typographic characters the report uses for plain ones
// and replace anything else outside that set, so nothing prints as garbage.
const SWAPS = { '→': '->', '←': '<-', '–': '-', '—': '-', '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '≤': '<=', '≥': '>=', '•': '-', ' ': ' ' };
export function pdfText(value) {
  return String(value ?? '')
    .replace(/[→←–—‘’“”…≤≥• ]/g, (c) => SWAPS[c])
    .replace(/[^\x20-\x7e\xa1-\xff]/g, '?');
}

export function pdfFileName(report) {
  const day = String(report.scannedAt || '').slice(0, 10) || 'report';
  return `email-check-${String(report.domain).replace(/[^a-z0-9.-]/gi, '_')}-${day}.pdf`;
}

/** "Nov 26, 2026, 12:00 UTC": the same on every computer. */
function when(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}, ${d.toISOString().slice(11, 16)} UTC`;
}

/**
 * @param JsPDF the jsPDF constructor (passed in so the page can load it lazily and tests can use the Node build)
 * @param report a Report (shared/domain-health/types.ts)
 * @param opts.shareUrl the report's private link, when it was saved
 * @param opts.compress false only in tests, so the page text can be read from the output
 * @returns the jsPDF document; call .save(pdfFileName(report)) in the browser
 */
export function buildReportPdf(JsPDF, report, { shareUrl = '', compress = true } = {}) {
  const doc = new JsPDF({ unit: 'pt', format: 'letter', compress });
  doc.setProperties({ title: pdfText(`Email & domain check: ${report.domain}`), subject: 'Email & domain check report', creator: 'mrtechsys.com' });
  const width = PAGE.w - PAGE.margin * 2;
  const bottom = PAGE.h - PAGE.margin - 18; // room for the footer
  let y = PAGE.margin;

  const font = (style, size, rgb = INK) => { doc.setFont('helvetica', style); doc.setFontSize(size); doc.setTextColor(...rgb); };
  const lineHeight = (size) => size * 1.35;
  const ensure = (h) => { if (y + h > bottom) { doc.addPage(); y = PAGE.margin; } };
  /** Wrapped text at x; breaks across pages line by line. */
  const para = (text, { x = PAGE.margin, w = width, style = 'normal', size = 10, rgb = INK, mono = false } = {}) => {
    if (mono) { doc.setFont('courier', style); doc.setFontSize(size); doc.setTextColor(...rgb); } else font(style, size, rgb);
    const lh = lineHeight(size);
    for (const line of doc.splitTextToSize(pdfText(text), w)) {
      ensure(lh);
      doc.text(line, x, y + size);
      y += lh;
    }
  };

  // Header
  doc.setFillColor(...GOLD);
  doc.rect(PAGE.margin, y, width, 2, 'F');
  y += 16;
  font('bold', 9, GOLD);
  doc.text('MRTECHSYS  ·  EMAIL & DOMAIN CHECK', PAGE.margin, y + 9);
  y += 24;

  font('bold', 44, GRADE_RGB[report.grade] || INK);
  doc.text(pdfText(report.grade), PAGE.margin, y + 40);
  const textX = PAGE.margin + 56;
  const headW = width - 56;
  const headTop = y;
  y += 2;
  para(report.domain, { x: textX, w: headW, style: 'bold', size: 18 });
  para(`Score ${Number(report.score) || 0} / 100  ·  checked ${when(report.scannedAt)}`, { x: textX, w: headW, size: 10, rgb: MUTED });
  para(fixCountLine(report), { x: textX, w: headW, size: 10, rgb: MUTED });
  y = Math.max(y, headTop + 52) + 8;
  if (shareUrl) {
    para(`Online report (with copy buttons): ${shareUrl}`, { size: 8.5, rgb: MUTED });
    para('This link works for 30 days from the check.', { size: 8.5, rgb: MUTED });
  }
  y += 6;

  // Sections
  for (const section of reportSections(report)) {
    ensure(40);
    y += 10;
    font('bold', 9, MUTED);
    doc.text(pdfText(section.title.toUpperCase()), PAGE.margin, y + 9);
    y += 16;
    doc.setDrawColor(226, 232, 240);
    doc.line(PAGE.margin, y, PAGE.margin + width, y);
    y += 6;

    for (const check of section.checks) {
      ensure(48);
      y += 6;
      const label = STATUS_LABEL[check.status] || check.status;
      font('bold', 8, STATUS_RGB[check.status] || MUTED);
      doc.text(pdfText(label.toUpperCase()), PAGE.margin, y + 11);
      const x = PAGE.margin + 86;
      const w = width - 86;
      para(check.title, { x, w, style: 'bold', size: 11 });
      para(check.summary, { x, w, size: 9.5 });
      if (check.fix) {
        y += 2;
        para(`Fix: ${check.fix}`, { x, w, size: 9.5, rgb: [51, 65, 85] });
      }
      if (check.record) {
        y += 4;
        para(`Add a ${check.record.type} record  ·  host: ${check.record.host}`, { x, w, size: 8.5, rgb: MUTED });
        para(check.record.value, { x: x + 8, w: w - 8, size: 8.5, mono: true, rgb: [120, 53, 15] });
      }
      y += 6;
    }
  }

  // What the check can't see
  if (report.notChecked?.length) {
    ensure(40);
    y += 12;
    font('bold', 9, MUTED);
    doc.text("WHAT THIS CHECK CAN'T SEE", PAGE.margin, y + 9);
    y += 18;
    for (const n of report.notChecked) para(`-  ${n}`, { size: 9, rgb: [51, 65, 85] });
  }

  ensure(40);
  y += 16;
  para('Want someone to fix this for you? Most of these take under an hour. Book a free review at mrtechsys.com.', { style: 'bold', size: 10 });

  // Footer on every page
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i += 1) {
    doc.setPage(i);
    font('normal', 8, MUTED);
    doc.text(pdfText(`${report.domain}  ·  mrtechsys.com/tools/email-check`), PAGE.margin, PAGE.h - PAGE.margin + 10);
    doc.text(`Page ${i} of ${pages}`, PAGE.w - PAGE.margin, PAGE.h - PAGE.margin + 10, { align: 'right' });
  }
  return doc;
}
