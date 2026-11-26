import type { CheckResult, Deps } from "./types.ts";

// ── Mail provider detection (used to write fix records that fit the owner's setup) ──

export interface Provider { name: string; spfInclude: string; dkimHelp: string }

const PROVIDERS: { match: RegExp; provider: Provider }[] = [
  { match: /(^|\.)google(mail)?\.com$|(^|\.)googlemail\.com$/, provider: { name: "Google Workspace", spfInclude: "_spf.google.com", dkimHelp: "Google Admin console → Apps → Gmail → Authenticate email" } },
  { match: /\.mail\.protection\.outlook\.com$/, provider: { name: "Microsoft 365", spfInclude: "spf.protection.outlook.com", dkimHelp: "Microsoft Defender portal → Email authentication settings → DKIM" } },
  { match: /(^|\.)zoho\.(com|eu|in)$/, provider: { name: "Zoho Mail", spfInclude: "zoho.com", dkimHelp: "Zoho Mail admin console → Domains → Email configuration → DKIM" } },
  { match: /(^|\.)secureserver\.net$/, provider: { name: "GoDaddy email", spfInclude: "secureserver.net", dkimHelp: "your GoDaddy email settings" } },
  { match: /(^|\.)mx\.cloudflare\.net$/, provider: { name: "Cloudflare Email Routing", spfInclude: "_spf.mx.cloudflare.net", dkimHelp: "the service you send mail from (Email Routing only receives)" } },
];

export function detectProvider(mxHosts: string[]): Provider | null {
  for (const host of mxHosts) {
    for (const { match, provider } of PROVIDERS) if (match.test(host)) return provider;
  }
  return null;
}

// ── MX ──

export async function checkMx(domain: string, deps: Deps): Promise<{ result: CheckResult; hosts: string[] }> {
  const records = await deps.dns.mx(domain);
  const hosts = records.map((r) => r.exchange);
  const base = { id: "mx", title: "Mail servers (MX)" };
  if (records.length === 1 && (records[0].exchange === "" || records[0].exchange === ".")) {
    return { hosts: [], result: { ...base, status: "info", severity: "none", summary: "This domain says it does not receive email (null MX).", fix: "" } };
  }
  if (records.length === 0) {
    return { hosts, result: { ...base, status: "fail", severity: "high", summary: "No mail servers are set, so email sent to this domain bounces.", fix: "Add the MX records your email provider gives you." } };
  }
  return { hosts, result: { ...base, status: "pass", severity: "none", summary: `Mail goes to ${hosts.join(", ")}.`, fix: "", details: { records } } };
}

// ── SPF ──

const LOOKUP_MECHANISMS = new Set(["include", "a", "mx", "ptr", "exists"]);
export const SPF_LOOKUP_LIMIT = 10;

export interface SpfAnalysis { record: string | null; count: number; lookups: number; all: string | null; errors: string[] }

/** Counts the DNS lookups an SPF record costs, following include: and redirect=. RFC 7208 allows 10. */
export async function analyzeSpf(domain: string, deps: Deps): Promise<SpfAnalysis> {
  const errors: string[] = [];
  let lookups = 0;
  const path: string[] = []; // the include chain we are inside, to catch loops (a repeat elsewhere is fine)

  async function spfRecords(name: string): Promise<string[]> {
    return (await deps.dns.txt(name)).filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
  }

  async function walk(name: string, depth: number): Promise<string | null> {
    if (path.includes(name)) { errors.push(`SPF include loop at ${name}`); return null; }
    path.push(name);
    try { return await walkRecord(name, depth); } finally { path.pop(); }
  }

  async function walkRecord(name: string, depth: number): Promise<string | null> {
    const recs = await spfRecords(name);
    if (recs.length === 0) { if (depth > 0) errors.push(`${name} is included but has no SPF record`); return null; }
    if (recs.length > 1) errors.push(`${name} has ${recs.length} SPF records; only one is allowed`);
    const terms = recs[0].trim().split(/\s+/).slice(1);
    let all: string | null = null;
    for (const term of terms) {
      const t = term.toLowerCase();
      const m = t.match(/^([+\-~?]?)([a-z0-9]+)(?:[:=](.*))?$/);
      if (!m) continue;
      const [, qualifier, mech, arg] = m;
      if (mech === "all") { all = (qualifier || "+") + "all"; continue; }
      if (LOOKUP_MECHANISMS.has(mech) || mech === "redirect") {
        lookups++;
        if (lookups > SPF_LOOKUP_LIMIT) return all;
        if ((mech === "include" || mech === "redirect") && arg) {
          const inner = await walk(arg, depth + 1);
          if (mech === "redirect" && all === null) all = inner;
        }
      }
    }
    return all;
  }

  const top = await spfRecords(domain);
  const all = await walk(domain, 0);
  return { record: top[0] ?? null, count: top.length, lookups, all, errors };
}

export async function checkSpf(domain: string, deps: Deps, provider: Provider | null): Promise<CheckResult> {
  const a = await analyzeSpf(domain, deps);
  const base = { id: "spf", title: "Sender list (SPF)", details: { record: a.record, lookups: a.lookups, all: a.all, errors: a.errors } };
  const suggested = `v=spf1 ${provider ? `include:${provider.spfInclude} ` : ""}-all`;
  if (!a.record) {
    return { ...base, status: "fail", severity: "critical", summary: "No SPF record. Gmail, Yahoo and Outlook may send your mail to spam or reject it.", fix: provider ? `Add this TXT record at the root of your domain. It allows ${provider.name}; add an include: for each other service that sends mail as you.` : "Add an SPF TXT record listing every service that sends mail as you (your email host, invoicing, newsletters).", record: { host: domain, type: "TXT", value: suggested } };
  }
  if (a.count > 1) {
    return { ...base, status: "fail", severity: "critical", summary: `There are ${a.count} SPF records. Mail servers treat that as broken and ignore all of them.`, fix: "Merge them into a single TXT record that starts with v=spf1." };
  }
  if (a.lookups > SPF_LOOKUP_LIMIT) {
    return { ...base, status: "fail", severity: "high", summary: `SPF needs more than ${SPF_LOOKUP_LIMIT} DNS lookups, so receivers stop checking and treat it as broken.`, fix: "Remove services you no longer use, or replace includes with their ip4:/ip6: ranges." };
  }
  if (a.all === "+all") {
    return { ...base, status: "fail", severity: "critical", summary: "SPF ends in +all, which lets anyone on the internet send mail as you.", fix: "Change +all to -all (or ~all while you test)." };
  }
  if (a.errors.length) {
    return { ...base, status: "warn", severity: "medium", summary: `SPF has problems: ${a.errors.join("; ")}.`, fix: "Fix or remove the includes listed above." };
  }
  if (a.all === null || a.all === "?all") {
    return { ...base, status: "warn", severity: "medium", summary: "SPF does not say what to do with mail from servers not on the list.", fix: "End the record with -all (or ~all)." };
  }
  return { ...base, status: "pass", severity: "none", summary: `One SPF record, ${a.lookups} of ${SPF_LOOKUP_LIMIT} lookups used, ending in ${a.all}.`, fix: "" };
}

// ── DKIM ──

/** Common selectors. DKIM keys can only be found by name, so this is a best-effort probe, not proof of absence. */
export const DKIM_SELECTORS = ["google", "selector1", "selector2", "k1", "k2", "s1", "s2", "resend", "default", "zoho", "mail", "dkim"];

const SELECTOR = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i;

export async function checkDkim(domain: string, deps: Deps, provider: Provider | null, extraSelectors: string[] = []): Promise<CheckResult> {
  const found: string[] = [];
  const revoked: string[] = [];
  let failedProbes = 0;
  const selectors = [...new Set([...DKIM_SELECTORS, ...extraSelectors.filter((s) => SELECTOR.test(s)).slice(0, 5)])];
  await Promise.all(
    selectors.map(async (sel) => {
      try {
        const txt = (await deps.dns.txt(`${sel}._domainkey.${domain}`)).join("");
        if (!/(^|;)\s*p=/i.test(txt) && !/v=DKIM1/i.test(txt)) return;
        if (/(^|;)\s*p=\s*(;|$)/i.test(txt)) revoked.push(sel);
        else found.push(sel);
      } catch { failedProbes++; /* a key found elsewhere still passes */ }
    }),
  );
  found.sort(); revoked.sort();
  const base = { id: "dkim", title: "Signature keys (DKIM)", details: { found, revoked, probed: selectors } };
  if (found.length) return { ...base, status: "pass", severity: "none", summary: `DKIM keys found for: ${found.join(", ")}.`, fix: "" };
  // Without a key, a lookup that failed might have been the one that holds it: that's "couldn't check", never "missing"
  // (a DNS outage must not tell a business its DKIM is gone).
  if (failedProbes > 0) throw new Error(`${failedProbes} of ${selectors.length} DKIM lookups failed`);
  return {
    ...base, status: "warn", severity: "high",
    summary: "No DKIM key was found under the common names. If your provider uses an unusual name it may still exist; otherwise your mail is unsigned and Gmail and Yahoo now require a signature.",
    fix: `${provider ? `Turn on DKIM in ${provider.dkimHelp}, then add the record it gives you.` : "Turn on DKIM signing in your email provider's settings and add the record it gives you."} If you already have DKIM, enter its selector (the part before ._domainkey) to check it.`,
  };
}

// ── DMARC ──

export function parseTags(record: string): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const part of record.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) tags[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return tags;
}

export async function checkDmarc(domain: string, deps: Deps): Promise<{ result: CheckResult; policy: string | null }> {
  const recs = (await deps.dns.txt(`_dmarc.${domain}`)).filter((t) => /^v=DMARC1\s*(;|$)/i.test(t.trim()));
  const base = { id: "dmarc", title: "Spoofing policy (DMARC)" };
  const starter = { host: `_dmarc.${domain}`, type: "TXT" as const, value: `v=DMARC1; p=none; rua=mailto:dmarc-reports@${domain}` };
  if (recs.length === 0) {
    return { policy: null, result: { ...base, status: "fail", severity: "critical", summary: "No DMARC record. Gmail and Yahoo require one from bulk senders, and anyone can spoof your domain without it.", fix: "Add this record to start (it only monitors; nothing gets blocked). Create the report mailbox or change the address first. After a few weeks of clean reports, move to p=quarantine.", record: starter } };
  }
  if (recs.length > 1) {
    return { policy: null, result: { ...base, status: "fail", severity: "high", summary: `There are ${recs.length} DMARC records, so receivers ignore them all.`, fix: "Keep a single v=DMARC1 record at _dmarc." } };
  }
  const tags = parseTags(recs[0]);
  const p = (tags.p ?? "").toLowerCase();
  const details = { record: recs[0], policy: p || null, pct: tags.pct ?? "100", rua: tags.rua ?? null };
  if (!["none", "quarantine", "reject"].includes(p)) {
    return { policy: null, result: { ...base, details, status: "fail", severity: "high", summary: "DMARC record has no valid p= policy, so it is ignored.", fix: "Set p=none, p=quarantine or p=reject.", record: starter } };
  }
  const noReports = !tags.rua;
  if (p === "none") {
    return { policy: p, result: { ...base, details, status: "warn", severity: "medium", summary: `DMARC is in monitor-only mode (p=none)${noReports ? " and no one receives the reports" : ""}. That meets the Gmail/Yahoo minimum but does not stop spoofing.`, fix: `${noReports ? "Add rua=mailto:<your address> to receive reports. " : ""}Once reports show only your own services, change to p=quarantine.` } };
  }
  if (noReports) {
    return { policy: p, result: { ...base, details, status: "warn", severity: "low", summary: `DMARC is enforcing (p=${p}) but no one receives reports, so you would not see legitimate mail being blocked.`, fix: "Add rua=mailto:<your address>." } };
  }
  return { policy: p, result: { ...base, details, status: "pass", severity: "none", summary: `DMARC is enforcing (p=${p}) and reports go to ${tags.rua}.`, fix: "" } };
}

// ── Domain expiry (RDAP) ──

interface RdapDomain { events?: { eventAction: string; eventDate: string }[] }
interface RdapBootstrap { services: [string[], string[]][] }

/** Some public services refuse requests that don't say who they are. */
export const USER_AGENT = "MrTechSys-DomainHealth/1.0 (+https://mrtechsys.com/tools/email-check)";

/** Finds the registry's RDAP server for the domain's TLD from IANA's bootstrap file; rdap.org as a fallback. */
export async function rdapUrl(domain: string, deps: Deps): Promise<string> {
  const tld = domain.slice(domain.lastIndexOf(".") + 1);
  try {
    const res = await deps.fetch("https://data.iana.org/rdap/dns.json", { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const boot = (await res.json()) as RdapBootstrap;
      const base = boot.services.find(([tlds]) => tlds.includes(tld))?.[1]?.find((u) => u.startsWith("https://"));
      if (base) return `${base.replace(/\/?$/, "/")}domain/${encodeURIComponent(domain)}`;
    }
  } catch { /* fall back */ }
  return `https://rdap.org/domain/${encodeURIComponent(domain)}`;
}

export async function checkDomainExpiry(domain: string, deps: Deps): Promise<CheckResult> {
  const base = { id: "domain-expiry", title: "Domain registration" };
  const res = await deps.fetch(await rdapUrl(domain, deps), { headers: { accept: "application/rdap+json", "user-agent": USER_AGENT }, signal: AbortSignal.timeout(6000) });
  if (res.status === 404) return { ...base, status: "info", severity: "none", summary: "The registry did not return a record (common for subdomains and some country domains).", fix: "" };
  if (!res.ok) throw new Error(`registry lookup failed with HTTP ${res.status}`);
  const body = (await res.json()) as RdapDomain;
  const exp = body.events?.find((e) => e.eventAction === "expiration")?.eventDate;
  if (!exp) return { ...base, status: "info", severity: "none", summary: "The registry does not publish an expiry date for this domain.", fix: "" };
  return expiryResult(base, "Domain", new Date(exp), deps.now(), "Renew it with your registrar and turn on auto-renew.");
}

function expiryResult(base: { id: string; title: string }, what: string, expires: Date, now: Date, fix: string): CheckResult {
  const days = Math.floor((expires.getTime() - now.getTime()) / 86_400_000);
  const date = expires.toISOString().slice(0, 10);
  const details = { expires: expires.toISOString(), daysLeft: days };
  if (days < 0) return { ...base, details, status: "fail", severity: "critical", summary: `${what} expired on ${date}.`, fix };
  if (days <= 14) return { ...base, details, status: "fail", severity: "high", summary: `${what} expires in ${days} days (${date}).`, fix };
  if (days <= 30) return { ...base, details, status: "warn", severity: "medium", summary: `${what} expires in ${days} days (${date}).`, fix };
  return { ...base, details, status: "pass", severity: "none", summary: `${what} is good until ${date} (${days} days).`, fix: "" };
}

// ── TLS certificate (Certificate Transparency via crt.sh) ──

interface CrtEntry { name_value: string; not_after: string }
interface SpotterEntry { dns_names: string[]; not_after: string; revoked?: boolean }

/** Expiry dates of current certificates naming the domain: Cert Spotter first (fast), crt.sh if that fails. */
async function certExpiries(domain: string, deps: Deps): Promise<{ names: string[]; notAfter: string }[]> {
  const headers = { "user-agent": USER_AGENT };
  try {
    const res = await deps.fetch(`https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(domain)}&expand=dns_names`, { headers, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`Cert Spotter HTTP ${res.status}`);
    return ((await res.json()) as SpotterEntry[]).filter((e) => !e.revoked).map((e) => ({ names: e.dns_names, notAfter: e.not_after }));
  } catch (first) {
    const res = await deps.fetch(`https://crt.sh/?q=${encodeURIComponent(domain)}&output=json&exclude=expired`, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`certificate logs unavailable (${first instanceof Error ? first.message : first}; crt.sh HTTP ${res.status})`);
    return ((await res.json()) as CrtEntry[]).map((e) => ({ names: e.name_value.split(/\s+/), notAfter: e.not_after }));
  }
}

/** Finds the newest unexpired certificate issued for the domain. This is what was issued, not necessarily what the server is serving. */
export async function checkCertificate(domain: string, deps: Deps): Promise<CheckResult> {
  const base = { id: "tls-cert", title: "Website certificate (HTTPS)" };
  const entries = await certExpiries(domain, deps);
  const covers = (names: string[]) => names.some((raw) => { const n = raw.toLowerCase(); return n === domain || n === `www.${domain}` || n === `*.${domain}`; });
  const now = deps.now().getTime();
  const valid = entries
    .filter((e) => covers(e.names))
    .map((e) => new Date(/Z$|[+-]\d\d:\d\d$/.test(e.notAfter) ? e.notAfter : `${e.notAfter}Z`))
    .filter((d) => !Number.isNaN(d.getTime()) && d.getTime() > now);
  if (valid.length === 0) {
    return { ...base, status: "warn", severity: "high", summary: "No current HTTPS certificate was found in the public certificate logs for this domain.", fix: "Check the site opens with https:// and no browser warning. If it doesn't, turn on HTTPS at your host (Cloudflare and most hosts do it for free)." };
  }
  const latest = new Date(Math.max(...valid.map((d) => d.getTime())));
  return expiryResult(base, "The newest certificate", latest, deps.now(), "Most hosts renew automatically; if yours doesn't, renew it now or switch on auto-renew.");
}

// ── Informational: MTA-STS and BIMI ──

export async function checkExtras(domain: string, deps: Deps): Promise<CheckResult[]> {
  const [sts, bimi] = await Promise.all([deps.dns.txt(`_mta-sts.${domain}`), deps.dns.txt(`default._bimi.${domain}`)]);
  const hasSts = sts.some((t) => /^v=STSv1/i.test(t));
  const hasBimi = bimi.some((t) => /^v=BIMI1/i.test(t));
  return [
    { id: "mta-sts", title: "Encrypted delivery (MTA-STS)", status: "info", severity: "none", summary: hasSts ? "MTA-STS is published." : "MTA-STS is not set up. It's optional and makes other servers deliver your mail encrypted.", fix: "" },
    { id: "bimi", title: "Logo in inbox (BIMI)", status: "info", severity: "none", summary: hasBimi ? "BIMI is published." : "BIMI is not set up. It's optional and needs DMARC enforcement first.", fix: "" },
  ];
}
