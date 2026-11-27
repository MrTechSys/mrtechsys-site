import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ChevronDown, Copy, Globe, HelpCircle, Info, Loader2, Mail, ThumbsDown, ThumbsUp, XCircle } from 'lucide-react';
import TurnstileWidget from '../components/TurnstileWidget';
import ConsultationModal from '../components/ConsultationModal';
import { fixCountLine, reportSections } from '../../shared/reportSections.ts';
import { CONSENT_TEXT } from '../../shared/site-check/consent.ts';

// Free website check (beta). API: functions/api/site-check/ (queue a scan, poll it, email it, feedback).
// Scans run on the separate scan runner (site-scan repository), which claims them from this site.
// Everything in a report is shown as text; the only links are to known help pages (see helpLink).

const STATUS = {
  fail: { icon: XCircle, color: 'text-red-400', ring: 'border-red-500/30', label: 'Needs fixing' },
  warn: { icon: AlertTriangle, color: 'text-amber-400', ring: 'border-amber-500/30', label: 'Worth fixing' },
  error: { icon: HelpCircle, color: 'text-slate-400', ring: 'border-white/10', label: "Couldn't check" },
  pass: { icon: CheckCircle2, color: 'text-emerald-400', ring: 'border-white/10', label: 'Good' },
  info: { icon: Info, color: 'text-slate-400', ring: 'border-white/10', label: 'Good to know' },
};
const GRADE_COLOR = { A: 'text-emerald-400', B: 'text-lime-300', C: 'text-amber-400', D: 'text-orange-400', F: 'text-red-400' };
const FOUND_VIA = { start: 'start page', link: 'linked', sitemap: 'from sitemap' };
const POLL_MS = 3000;
const POLL_GIVE_UP_MS = 20 * 60 * 1000;

const path = (u) => { try { const x = new URL(u); return x.pathname + x.search + x.hash || '/'; } catch { return String(u); } };
/** Only links to the accessibility rule pages axe-core points at; anything else in a report stays text. */
const helpLink = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && x.hostname === 'dequeuniversity.com' ? x.href : null; } catch { return null; } };

function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}
      className="inline-flex items-center gap-1 text-xs font-mono text-[#D4AF37] hover:text-amber-300 transition-colors">
      <Copy className="w-3.5 h-3.5" /> {done ? 'Copied' : label}
    </button>
  );
}

/** The parts of a check's details worth showing: which pages, files or rules. */
function Details({ details }) {
  const [open, setOpen] = useState(false);
  if (!details) return null;
  const rules = Array.isArray(details.rules) ? details.rules.slice(0, 30) : [];
  const pages = Array.isArray(details.pages) ? details.pages.slice(0, 20) : [];
  const files = Array.isArray(details.files) ? details.files.slice(0, 20) : [];
  const dupes = Array.isArray(details.duplicates) ? details.duplicates.slice(0, 10) : [];
  if (!rules.length && !pages.length && !files.length && !dupes.length) return null;
  return (
    <div className="mt-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="text-xs text-slate-500 hover:text-slate-300 inline-flex items-center gap-1">
        <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} /> Where
      </button>
      {open && (
        <div className="mt-2 rounded-lg bg-[#07090E] border border-white/10 p-3 text-xs text-slate-400 space-y-1 break-all">
          {rules.map((r, i) => {
            const href = helpLink(r.helpUrl);
            return (
              <div key={`r${i}`}>
                {href ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-amber-200 underline">{String(r.help ?? r.id)}</a> : <span className="text-amber-200">{String(r.help ?? r.id)}</span>}
                {' '}· {Number(r.elements) || 0} element{Number(r.elements) === 1 ? '' : 's'}{r.pages ? ` on ${Number(r.pages)} page${Number(r.pages) === 1 ? '' : 's'}` : ''}
              </div>
            );
          })}
          {pages.map((p, i) => <div key={`p${i}`} className="font-mono">{path(p.url)}{p.status ? ` · ${Number(p.status)}` : ''}</div>)}
          {files.map((f, i) => <div key={`f${i}`} className="font-mono">{path(f.url)}{f.status ? ` · ${Number(f.status)}` : ''}</div>)}
          {dupes.map((d, i) => <div key={`d${i}`}>"{String(d.title)}" on {Array.isArray(d.pages) ? d.pages.slice(0, 5).map(path).join(', ') : ''}</div>)}
        </div>
      )}
    </div>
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
          {check.status !== 'pass' && <Details details={check.details} />}
        </div>
      </div>
    </li>
  );
}

function EmailReportForm({ shareId }) {
  const [email, setEmail] = useState('');
  const [contactMe, setContactMe] = useState(false);
  const [token, setToken] = useState(null);
  const [state, setState] = useState({ status: 'idle', message: '' });
  const turnstileRef = useRef(null);

  async function send(e) {
    e.preventDefault();
    if (!email.trim() || !token || state.status === 'sending') return;
    setState({ status: 'sending', message: '' });
    try {
      const res = await fetch('/api/site-check/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: shareId, email: email.trim(), contactMe, turnstileToken: token }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "We couldn't send the email. Please try again later.");
      setState({ status: 'sent', message: data.contactSaved ? `Sent to ${email.trim()}. We'll be in touch about improving your site.` : `Sent to ${email.trim()}. Check your inbox (and spam folder, just in case).` });
    } catch (err) {
      setState({ status: 'error', message: err.message });
    } finally {
      turnstileRef.current?.reset();
    }
  }

  if (state.status === 'sent') return <p className="mt-4 rounded-xl border border-emerald-500/30 bg-[#0B0F17] p-4 text-sm text-emerald-300" role="status">{state.message}</p>;
  return (
    <form onSubmit={send} className="mt-4 rounded-xl border border-white/10 bg-[#0B0F17] p-5 space-y-3">
      <label className="block">
        <span className="text-sm text-slate-300">Email the results to</span>
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@yourbusiness.com" autoComplete="email" maxLength={254}
          className="mt-1 w-full rounded-lg bg-[#07090E] border border-white/10 px-4 py-2.5 text-white placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60" />
      </label>
      <label className="flex items-start gap-2 text-sm text-slate-400">
        <input type="checkbox" checked={contactMe} onChange={(e) => setContactMe(e.target.checked)} className="mt-1 accent-[#D4AF37]" />
        <span>{CONSENT_TEXT} <span className="text-slate-600">(optional)</span></span>
      </label>
      <TurnstileWidget ref={turnstileRef} onToken={setToken} className="flex justify-center" />
      <button type="submit" disabled={state.status === 'sending' || !email.trim() || !token}
        className="w-full inline-flex justify-center items-center gap-2 border border-[#D4AF37]/50 text-[#D4AF37] font-bold font-mono text-xs uppercase tracking-wider px-6 py-2.5 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed">
        {state.status === 'sending' ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : 'Email me the results'}
      </button>
      {state.status === 'error' && <p className="text-sm text-red-300 text-center" role="alert">{state.message}</p>}
      <p className="text-xs text-slate-600 text-center">One email. We only keep your address if you tick the box. <a href="/privacy.html" className="underline hover:text-slate-400">Privacy policy</a></p>
    </form>
  );
}

function Feedback({ shareId }) {
  const [answer, setAnswer] = useState(null);
  const [comment, setComment] = useState('');
  const [state, setState] = useState('idle'); // idle | sending | saved | error
  async function save(accurate, withComment = '') {
    setState('sending');
    try {
      const res = await fetch('/api/site-check/feedback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: shareId, accurate, ...(withComment ? { comment: withComment } : {}) }) });
      setState(res.ok ? 'saved' : 'error');
    } catch { setState('error'); }
  }
  if (state === 'saved') return <p className="text-sm text-emerald-300" role="status">Thanks, that helps us improve the beta.</p>;
  return (
    <div>
      <p className="text-sm text-slate-300">Was this report accurate?</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => { setAnswer(true); void save(true); }} disabled={state === 'sending'} className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:border-emerald-500/40"><ThumbsUp className="w-3.5 h-3.5" /> Yes</button>
        <button type="button" onClick={() => setAnswer(false)} disabled={state === 'sending'} className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-3 py-1.5 text-xs text-slate-300 hover:border-red-500/40"><ThumbsDown className="w-3.5 h-3.5" /> Not quite</button>
      </div>
      {answer === false && (
        <form onSubmit={(e) => { e.preventDefault(); void save(false, comment.trim()); }} className="mt-3 space-y-2">
          <textarea value={comment} onChange={(e) => setComment(e.target.value)} maxLength={500} rows={3} placeholder="What looked wrong? (optional)"
            className="w-full rounded-lg bg-[#07090E] border border-white/10 px-3 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60" />
          <button type="submit" disabled={state === 'sending'} className="text-xs font-mono text-[#D4AF37] hover:text-amber-300">Send</button>
        </form>
      )}
      {state === 'error' && <p className="mt-2 text-xs text-red-300" role="alert">Couldn't save that. Please try again later.</p>}
    </div>
  );
}

function ReportView({ report, host, shareId, onConsult }) {
  const shareUrl = shareId ? `${window.location.origin}/tools/site-check/${shareId}` : '';
  const [emailOpen, setEmailOpen] = useState(false);
  const [pagesOpen, setPagesOpen] = useState(false);
  return (
    <div className="mt-10">
      <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-[#D4AF37]/30 bg-[#0B0F17] p-6">
        <div className={`text-6xl font-extrabold ${GRADE_COLOR[report.grade] || 'text-white'}`}>{report.grade}</div>
        <div className="flex-1 min-w-[12rem]">
          <div className="text-white text-lg font-semibold break-all">{host}</div>
          <div className="text-slate-400 text-sm">Score {report.score} / 100 · checked {new Date(report.scannedAt).toLocaleString()}</div>
          <div className="text-slate-400 text-sm mt-1">{fixCountLine(report)}</div>
        </div>
        <div className="flex flex-col items-start gap-2">
          {shareUrl && <CopyButton text={shareUrl} label="Copy report link" />}
          {shareId && (
            <button type="button" onClick={() => setEmailOpen((v) => !v)} aria-expanded={emailOpen} className="inline-flex items-center gap-1 text-xs font-mono text-[#D4AF37] hover:text-amber-300 transition-colors">
              <Mail className="w-3.5 h-3.5" /> Email me the results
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
        <button type="button" onClick={() => setPagesOpen((v) => !v)} aria-expanded={pagesOpen} className="text-sm font-semibold text-white inline-flex items-center gap-2">
          <ChevronDown className={`w-4 h-4 transition-transform ${pagesOpen ? 'rotate-180' : ''}`} /> Pages we checked ({report.pages.length})
        </button>
        {pagesOpen && (
          <ul className="mt-3 space-y-1 text-xs font-mono text-slate-400 break-all">
            {report.pages.map((p) => <li key={p.url}>{path(p.url)} <span className="text-slate-600">· {p.status ?? 'no answer'} · {FOUND_VIA[p.foundVia] || p.foundVia}</span></li>)}
          </ul>
        )}
      </section>

      <section className="mt-4 rounded-xl border border-white/10 bg-[#0B0F17] p-5">
        <h2 className="text-sm font-semibold text-white">What this check can't see</h2>
        <ul className="mt-2 space-y-1 text-sm text-slate-400 list-disc pl-5">{report.notChecked.map((n) => <li key={n}>{n}</li>)}</ul>
      </section>

      {shareId && <section className="mt-4 rounded-xl border border-white/10 bg-[#0B0F17] p-5"><Feedback shareId={shareId} /></section>}

      <div className="mt-8 rounded-2xl border border-[#D4AF37]/30 bg-gradient-to-br from-[#121824] to-[#0B0F17] p-6 text-center">
        <p className="text-white font-semibold">Want someone to fix this for you?</p>
        <p className="text-slate-400 text-sm mt-1">We'll walk through your report with you, free, and tell you what's worth fixing first.</p>
        <button type="button" onClick={onConsult} className="mt-4 inline-flex items-center gap-2 bg-gradient-to-r from-[#D4AF37] to-[#EAB308] text-[#07090E] font-bold font-mono text-xs uppercase tracking-wider px-6 py-3 rounded-lg">
          Book a free review
        </button>
      </div>
    </div>
  );
}

function ForSiteOwners() {
  return (
    <section id="for-site-owners" className="mt-16 rounded-xl border border-white/10 bg-[#0B0F17] p-6 text-sm text-slate-400 leading-relaxed scroll-mt-32">
      <h2 className="text-white font-semibold text-base">For website owners: about our scanner</h2>
      <p className="mt-2">
        If you saw <code className="text-slate-300">MrTechSysSiteCheck</code> in your logs, someone asked this free tool to check your site.
        It behaves like one visitor: it loads up to 10 of your pages once, never clicks, types or submits anything, sends only
        normal page requests (GET), and scans each site at most once a day.
      </p>
      <p className="mt-2">
        It follows your robots.txt. To stop it, add:
      </p>
      <pre className="mt-2 rounded-lg bg-[#07090E] border border-white/10 p-3 font-mono text-xs text-amber-200">User-agent: MrTechSysSiteCheck{'\n'}Disallow: /</pre>
      <p className="mt-2">
        Or email <a href="mailto:support@mrtechsys.com?subject=Website%20check%20opt-out" className="text-[#D4AF37] underline">support@mrtechsys.com</a> from
        your domain and we'll add it to our do-not-scan list.
      </p>
    </section>
  );
}

const SiteCheckPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [url, setUrl] = useState('');
  const [token, setToken] = useState(null);
  // idle | submitting | waiting | done
  const [state, setState] = useState({ status: id ? 'waiting' : 'idle', job: null, error: '' });
  const [consultOpen, setConsultOpen] = useState(false);
  const turnstileRef = useRef(null);

  // Poll the job behind the id in the address until it's done or failed.
  useEffect(() => {
    if (!id) return undefined;
    let stopped = false;
    let timer;
    const started = Date.now();
    const poll = async () => {
      try {
        const res = await fetch(`/api/site-check?id=${encodeURIComponent(id)}`);
        const data = await res.json().catch(() => ({}));
        if (stopped) return;
        if (!res.ok) { setState({ status: 'idle', job: null, error: data.message || 'That report could not be loaded.' }); return; }
        if (data.status === 'done') { setState({ status: 'done', job: data, error: '' }); return; }
        if (data.status === 'failed') { setState({ status: 'idle', job: null, error: data.error?.message || 'The scan could not finish.' }); return; }
        setState({ status: 'waiting', job: data, error: '' });
        if (Date.now() - started > POLL_GIVE_UP_MS) { setState({ status: 'idle', job: null, error: 'This is taking much longer than usual. Please try again later.' }); return; }
      } catch {
        if (stopped) return;
      }
      timer = setTimeout(poll, POLL_MS);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [id]);

  async function submit(e) {
    e.preventDefault();
    if (!url.trim() || !token || state.status === 'submitting') return;
    setState((s) => ({ ...s, status: 'submitting', error: '' }));
    try {
      const res = await fetch('/api/site-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim(), turnstileToken: token }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || 'The check could not start. Please try again.');
      setState({ status: 'waiting', job: null, error: '' });
      navigate(`/tools/site-check/${data.id}`);
    } catch (err) {
      setState((s) => ({ ...s, status: s.job?.report ? 'done' : 'idle', error: err.message }));
    } finally {
      turnstileRef.current?.reset();
    }
  }

  const waiting = state.status === 'waiting';
  const job = state.job;

  return (
    <div className="pt-32 pb-24 min-h-screen px-4">
      <div className="max-w-3xl mx-auto">
        <span className="font-mono text-xs text-[#D4AF37] tracking-widest uppercase font-bold">Free tool · no sign-up · <span className="rounded bg-[#D4AF37]/15 px-1.5 py-0.5">Beta</span></span>
        <h1 className="text-3xl md:text-4xl font-extrabold text-white mt-2 flex items-center gap-3">
          <Globe className="w-9 h-9 text-[#D4AF37]" /> How healthy is your website?
        </h1>
        <p className="text-slate-400 mt-3 leading-relaxed">
          We load up to 10 pages of your site in a real browser and check what visitors and Google run into: broken pages and
          images, accessibility problems, phone layout, search basics and loading speed. Each problem comes with a plain-English fix.
        </p>

        <form onSubmit={submit} className="mt-8 rounded-2xl border border-white/10 bg-[#0B0F17] p-5 space-y-4">
          <label className="block">
            <span className="text-sm text-slate-300">Your website</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="yourbusiness.com" autoComplete="url" inputMode="url" maxLength={2000}
              className="mt-1 w-full rounded-lg bg-[#07090E] border border-white/10 px-4 py-3 text-white placeholder-slate-600 focus:outline-none focus:border-[#D4AF37]/60" />
          </label>
          <TurnstileWidget ref={turnstileRef} onToken={setToken} className="flex justify-center" />
          <button type="submit" disabled={state.status === 'submitting' || waiting || !url.trim() || !token}
            className="w-full inline-flex justify-center items-center gap-2 bg-gradient-to-r from-[#D4AF37] to-[#EAB308] text-[#07090E] font-bold font-mono text-sm uppercase tracking-wider px-6 py-3 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed">
            {state.status === 'submitting' ? <><Loader2 className="w-4 h-4 animate-spin" /> Starting…</> : 'Check my website'}
          </button>
          {state.error && <p className="text-sm text-red-300 text-center" role="alert">{state.error}</p>}
          <p className="text-xs text-slate-600 text-center">
            Reports are kept for 30 days at a private link. The scan only loads pages; it never fills in forms. <a href="#for-site-owners" className="underline hover:text-slate-400">About our scanner</a>
          </p>
        </form>

        {waiting && (
          <div className="mt-10 rounded-2xl border border-white/10 bg-[#0B0F17] p-6 text-center" role="status" aria-live="polite">
            <Loader2 className="w-6 h-6 animate-spin text-[#D4AF37] mx-auto" />
            <p className="mt-3 text-white font-semibold">{job?.host ? `Checking ${job.host}` : 'Loading…'}</p>
            <p className="mt-1 text-sm text-slate-400">
              {job?.status === 'leased' ? 'Scanning now. This usually takes under a minute.'
                : job?.status === 'queued' ? (job.position > 0 ? `Waiting in line (${job.position} ahead of you).` : "You're next.")
                  : ''}
            </p>
            <p className="mt-2 text-xs text-slate-600">You can leave this page open, or come back to this address later.</p>
          </div>
        )}

        {state.status === 'done' && job?.report && <ReportView report={job.report} host={job.host} shareId={job.id} onConsult={() => setConsultOpen(true)} />}

        <ForSiteOwners />
      </div>

      <ConsultationModal
        isOpen={consultOpen}
        onClose={() => setConsultOpen(false)}
        contextTitle={job?.report ? `Website Health Review: ${job.host} (grade ${job.report.grade})` : 'Website Health Review'}
        selectedBuild={['website']}
        selectedCsps={['cloudflare']}
        source="site_check"
      />
    </div>
  );
};

export default SiteCheckPage;
