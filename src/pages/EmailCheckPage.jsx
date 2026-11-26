import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ChevronDown, Copy, Download, HelpCircle, Info, Link2, Loader2, Mail, MailCheck, XCircle } from 'lucide-react';
import TurnstileWidget from '../components/TurnstileWidget';
import ConsultationModal from '../components/ConsultationModal';
import { fixCountLine, reportSections } from '../../shared/reportSections.ts';

// Free email & domain check. API: functions/api/email-check.ts (scan, share link) and email-check-send.ts (email it).
// Checks: shared/domain-health/. PDF: src/lib/emailCheckPdf.js, loaded only when someone downloads one.

const STATUS = {
  fail: { icon: XCircle, color: 'text-red-400', ring: 'border-red-500/30', label: 'Needs fixing' },
  warn: { icon: AlertTriangle, color: 'text-amber-400', ring: 'border-amber-500/30', label: 'Worth fixing' },
  error: { icon: HelpCircle, color: 'text-slate-400', ring: 'border-white/10', label: "Couldn't check" },
  pass: { icon: CheckCircle2, color: 'text-emerald-400', ring: 'border-white/10', label: 'Good' },
  info: { icon: Info, color: 'text-slate-400', ring: 'border-white/10', label: 'Good to know' },
};
const GRADE_COLOR = { A: 'text-emerald-400', B: 'text-lime-300', C: 'text-amber-400', D: 'text-orange-400', F: 'text-red-400' };

function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}
      className="inline-flex items-center gap-1 text-xs font-mono text-[#D4AF37] hover:text-amber-300 transition-colors"
    >
      <Copy className="w-3.5 h-3.5" /> {done ? 'Copied' : label}
    </button>
  );
}

function CheckRow({ check }) {
  const s = STATUS[check.status] || STATUS.info;
  const Icon = s.icon;
  return (
    <li className={`rounded-xl border ${s.ring} bg-[#0B0F17] p-4`}>
      <div className="flex items-start gap-3">
        <Icon className={`w-5 h-5 mt-0.5 shrink-0 ${s.color}`} aria-label={s.label} />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-white">{check.title}</h3>
          <p className="text-sm text-slate-300 mt-1 leading-relaxed">{check.summary}</p>
          {check.fix && <p className="text-sm text-slate-400 mt-2 leading-relaxed"><span className="text-[#D4AF37] font-semibold">Fix: </span>{check.fix}</p>}
          {check.record && (
            <div className="mt-3 rounded-lg bg-[#07090E] border border-white/10 p-3 font-mono text-xs">
              <div className="flex items-center justify-between gap-2 text-slate-500">
                <span>TXT record · host <span className="text-slate-300">{check.record.host}</span></span>
                <CopyButton text={check.record.value} />
              </div>
              <code className="block mt-2 text-amber-200 break-all">{check.record.value}</code>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function PdfButton({ report, shareUrl }) {
  const [state, setState] = useState('idle'); // idle | working | failed
  async function download() {
    setState('working');
    try {
      const [{ jsPDF }, { buildReportPdf, pdfFileName }] = await Promise.all([import('jspdf'), import('../lib/emailCheckPdf.js')]);
      buildReportPdf(jsPDF, report, { shareUrl }).save(pdfFileName(report));
      setState('idle');
    } catch (err) {
      console.error('[email-check] PDF failed:', err);
      setState('failed');
    }
  }
  return (
    <button type="button" onClick={download} disabled={state === 'working'}
      className="inline-flex items-center gap-1 text-xs font-mono text-[#D4AF37] hover:text-amber-300 transition-colors disabled:opacity-50">
      {state === 'working' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
      {state === 'failed' ? 'PDF failed, try again' : 'Download PDF'}
    </button>
  );
}

function EmailReportForm({ shareId }) {
  const [email, setEmail] = useState('');
  const [followUp, setFollowUp] = useState(false);
  const [token, setToken] = useState(null);
  const [state, setState] = useState({ status: 'idle', message: '' }); // idle | sending | sent | error
  const turnstileRef = useRef(null);

  async function send(e) {
    e.preventDefault();
    if (!email.trim() || !token || state.status === 'sending') return;
    setState({ status: 'sending', message: '' });
    try {
      const res = await fetch('/api/email-check-send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: shareId, email: email.trim(), followUp, turnstileToken: token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "We couldn't send the email. You can download the PDF instead.");
      setState({
        status: 'sent',
        message: data.followUp ? `Sent to ${email.trim()}. We'll be in touch about fixing it.` : `Sent to ${email.trim()}. Check your inbox (and spam folder, just in case).`,
      });
    } catch (err) {
      setState({ status: 'error', message: err.message });
    } finally {
      turnstileRef.current?.reset(); // tokens are single-use
    }
  }

  if (state.status === 'sent') {
    return <p className="mt-4 rounded-xl border border-emerald-500/30 bg-[#0B0F17] p-4 text-sm text-emerald-300" role="status">{state.message}</p>;
  }
  return (
    <form onSubmit={send} className="mt-4 rounded-xl border border-white/10 bg-[#0B0F17] p-5 space-y-3">
      <label className="block">
        <span className="text-sm text-slate-300">Send a summary and the report link to</span>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourbusiness.com" autoComplete="email" maxLength={254}
          className="mt-1 w-full rounded-lg bg-[#07090E] border border-white/10 px-4 py-2.5 text-white placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60" />
      </label>
      <label className="flex items-start gap-2 text-sm text-slate-400">
        <input type="checkbox" checked={followUp} onChange={(e) => setFollowUp(e.target.checked)} className="mt-1 accent-[#D4AF37]" />
        <span>Have MrTechSys follow up about fixing this (optional)</span>
      </label>
      <TurnstileWidget ref={turnstileRef} onToken={setToken} className="flex justify-center" />
      <button type="submit" disabled={state.status === 'sending' || !email.trim() || !token}
        className="w-full inline-flex justify-center items-center gap-2 border border-[#D4AF37]/50 text-[#D4AF37] font-bold font-mono text-xs uppercase tracking-wider px-6 py-2.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed">
        {state.status === 'sending' ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : 'Email it to me'}
      </button>
      {state.status === 'error' && <p className="text-sm text-red-300 text-center" role="alert">{state.message}</p>}
      <p className="text-xs text-slate-600 text-center">One email, no mailing list. <a href="/privacy.html" className="underline hover:text-slate-400">Privacy policy</a></p>
    </form>
  );
}

function ReportView({ report, shareId, onConsult }) {
  const shareUrl = shareId ? `${window.location.origin}/tools/email-check/${shareId}` : '';
  const scanned = new Date(report.scannedAt);
  const [emailOpen, setEmailOpen] = useState(false);

  return (
    <div className="mt-10">
      <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-[#D4AF37]/30 bg-[#0B0F17] p-6">
        <div className={`text-6xl font-extrabold ${GRADE_COLOR[report.grade] || 'text-white'}`}>{report.grade}</div>
        <div className="flex-1 min-w-[12rem]">
          <div className="text-white text-lg font-semibold break-all">{report.domain}</div>
          <div className="text-slate-400 text-sm">Score {report.score} / 100 · checked {scanned.toLocaleString()}</div>
          <div className="text-slate-400 text-sm mt-1">{fixCountLine(report)}</div>
        </div>
        <div className="flex flex-col items-start gap-2">
          {shareUrl && <CopyButton text={shareUrl} label="Copy report link" />}
          <PdfButton report={report} shareUrl={shareUrl} />
          {shareId && (
            <button type="button" onClick={() => setEmailOpen((v) => !v)} aria-expanded={emailOpen}
              className="inline-flex items-center gap-1 text-xs font-mono text-[#D4AF37] hover:text-amber-300 transition-colors">
              <Mail className="w-3.5 h-3.5" /> Email me this report
            </button>
          )}
        </div>
      </div>

      {emailOpen && shareId && <EmailReportForm key={shareId} shareId={shareId} />}

      {reportSections(report).map((s) => (
        <section key={s.key} className="mt-8">
          <h2 className="text-xs font-mono uppercase tracking-widest text-slate-500 mb-3">{s.title}</h2>
          <ul className="space-y-3">{s.checks.map((c) => <CheckRow key={c.id} check={c} />)}</ul>
        </section>
      ))}

      <section className="mt-8 rounded-xl border border-white/10 bg-[#0B0F17] p-5">
        <h2 className="text-sm font-semibold text-white">What this check can't see</h2>
        <ul className="mt-2 space-y-1 text-sm text-slate-400 list-disc pl-5">{report.notChecked.map((n) => <li key={n}>{n}</li>)}</ul>
      </section>

      <div className="mt-8 rounded-2xl border border-[#D4AF37]/30 bg-gradient-to-br from-[#121824] to-[#0B0F17] p-6 text-center">
        <p className="text-white font-semibold">Want someone to fix this for you?</p>
        <p className="text-slate-400 text-sm mt-1">Most of these take under an hour. We'll walk through your report with you, free.</p>
        <button type="button" onClick={onConsult} className="mt-4 inline-flex items-center gap-2 bg-gradient-to-r from-[#D4AF37] to-[#EAB308] text-[#07090E] font-bold font-mono text-xs uppercase tracking-wider px-6 py-3 rounded-lg">
          Book a free review
        </button>
      </div>
    </div>
  );
}

const EmailCheckPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [domain, setDomain] = useState('');
  const [selector, setSelector] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [token, setToken] = useState(null);
  const [state, setState] = useState({ status: id ? 'loading' : 'idle', report: null, shareId: id || null, error: '' });
  const [consultOpen, setConsultOpen] = useState(false);
  const turnstileRef = useRef(null);

  useEffect(() => {
    if (!id) return;
    if (state.shareId === id && state.report) return; // just scanned; the URL caught up
    let cancelled = false;
    setState((s) => ({ ...s, status: 'loading', error: '' }));
    fetch(`/api/email-check?id=${encodeURIComponent(id)}`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) throw new Error(data.message || 'That report could not be loaded.');
        setDomain(data.report.domain);
        setState({ status: 'done', report: data.report, shareId: data.id, error: '' });
      })
      .catch((err) => { if (!cancelled) setState({ status: 'idle', report: null, shareId: null, error: err.message }); });
    return () => { cancelled = true; };
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(e) {
    e.preventDefault();
    if (!domain.trim() || !token || state.status === 'scanning') return;
    setState((s) => ({ ...s, status: 'scanning', error: '' }));
    try {
      const res = await fetch('/api/email-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: domain.trim(), dkimSelector: selector.trim() || undefined, turnstileToken: token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'The check could not finish. Please try again.');
      setState({ status: 'done', report: data.report, shareId: data.id, error: '' });
      if (data.id) navigate(`/tools/email-check/${data.id}`, { replace: false });
    } catch (err) {
      setState((s) => ({ ...s, status: s.report ? 'done' : 'idle', error: err.message }));
    } finally {
      turnstileRef.current?.reset(); // tokens are single-use
    }
  }

  const busy = state.status === 'scanning' || state.status === 'loading';

  return (
    <div className="pt-32 pb-24 min-h-screen px-4">
      <div className="max-w-3xl mx-auto">
        <span className="font-mono text-xs text-[#D4AF37] tracking-widest uppercase font-bold">Free tool · no sign-up</span>
        <h1 className="text-3xl md:text-4xl font-extrabold text-white mt-2 flex items-center gap-3">
          <MailCheck className="w-9 h-9 text-[#D4AF37]" /> Is your email landing in spam?
        </h1>
        <p className="text-slate-400 mt-3 leading-relaxed">
          Gmail, Yahoo and Outlook now reject or spam-folder mail from domains without SPF, DKIM and DMARC.
          Enter your business domain to see what's set up, what's missing, and the exact records to add. It also checks
          when your domain and HTTPS certificate expire.
        </p>

        <form onSubmit={submit} className="mt-8 rounded-2xl border border-white/10 bg-[#0B0F17] p-5 space-y-4">
          <label className="block">
            <span className="text-sm text-slate-300">Your domain or work email</span>
            <input
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="yourbusiness.com"
              autoComplete="url"
              inputMode="url"
              maxLength={300}
              className="mt-1 w-full rounded-lg bg-[#07090E] border border-white/10 px-4 py-3 text-white placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60"
            />
          </label>

          <button type="button" onClick={() => setShowAdvanced((v) => !v)} className="text-xs text-slate-500 hover:text-slate-300 inline-flex items-center gap-1">
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} /> I know my DKIM selector
          </button>
          {showAdvanced && (
            <label className="block">
              <span className="text-xs text-slate-400">DKIM selector (the part before <code>._domainkey</code>)</span>
              <input value={selector} onChange={(e) => setSelector(e.target.value)} placeholder="e.g. s1" maxLength={63}
                className="mt-1 w-full rounded-lg bg-[#07090E] border border-white/10 px-4 py-2 text-white text-sm placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60" />
            </label>
          )}

          <TurnstileWidget ref={turnstileRef} onToken={setToken} className="flex justify-center" />

          <button type="submit" disabled={busy || !domain.trim() || !token}
            className="w-full inline-flex justify-center items-center gap-2 bg-gradient-to-r from-[#D4AF37] to-[#EAB308] text-[#07090E] font-bold font-mono text-sm uppercase tracking-wider px-6 py-3 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed">
            {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> {state.status === 'loading' ? 'Loading report…' : 'Checking…'}</> : 'Check my domain'}
          </button>
          {state.error && <p className="text-sm text-red-300 text-center" role="alert">{state.error}</p>}
          <p className="text-xs text-slate-600 text-center flex items-center justify-center gap-1">
            <Link2 className="w-3 h-3" /> Reports use only public DNS and registry data and are kept for 30 days at a private link.
          </p>
        </form>

        {state.report && <ReportView report={state.report} shareId={state.shareId} onConsult={() => setConsultOpen(true)} />}
      </div>

      {/* No diagnosticMetrics: the modal reads those as payroll-leakage figures and would invent numbers. */}
      <ConsultationModal
        isOpen={consultOpen}
        onClose={() => setConsultOpen(false)}
        contextTitle={state.report ? `Email & Domain Health Review: ${state.report.domain} (grade ${state.report.grade})` : 'Email & Domain Health Review'}
        selectedBuild={['email', 'dns']}
        selectedCsps={['cloudflare']}
        source="email_check"
      />
    </div>
  );
};

export default EmailCheckPage;
