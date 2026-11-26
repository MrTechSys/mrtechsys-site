import type { CheckResult, Deps, Report, Severity } from "./types.ts";
import { normalizeDomain } from "./domain.ts";
import { checkCertificate, checkDkim, checkDmarc, checkDomainExpiry, checkExtras, checkMx, checkSpf, detectProvider } from "./checks.ts";

export type { CheckResult, Deps, Report } from "./types.ts";
export { normalizeDomain } from "./domain.ts";
export { dohResolver } from "./dns.ts";

const PENALTY: Record<Severity, number> = { critical: 30, high: 18, medium: 8, low: 3, none: 0 };

export const NOT_CHECKED = [
  "Your spam complaint rate (Gmail requires under 0.3%); see Google Postmaster Tools.",
  "Whether bulk mail has one-click unsubscribe.",
  "Whether your sending IP is on a blocklist.",
  "Whether SPF and DKIM line up with the From address on the mail you actually send.",
];

function failed(id: string, title: string, err: unknown): CheckResult {
  return { id, title, status: "error", severity: "none", summary: `Couldn't check this right now (${err instanceof Error ? err.message : String(err)}).`, fix: "Run the scan again in a few minutes." };
}

async function safe(id: string, title: string, fn: () => Promise<CheckResult>): Promise<CheckResult> {
  try { return await fn(); } catch (err) { return failed(id, title, err); }
}

export function scoreChecks(checks: CheckResult[]): { score: number; grade: Report["grade"] } {
  // sender-rules is a summary of SPF, DKIM and DMARC, so it doesn't cost points twice.
  const score = Math.max(0, 100 - checks.filter((c) => c.id !== "sender-rules" && (c.status === "fail" || c.status === "warn")).reduce((n, c) => n + PENALTY[c.severity], 0));
  const grade = score >= 90 ? "A" : score >= 75 ? "B" : score >= 60 ? "C" : score >= 40 ? "D" : "F";
  return { score, grade };
}

export interface CheckOptions {
  /** DKIM selectors the owner knows about, probed along with the common ones (up to 5). */
  dkimSelectors?: string[];
}

/** Runs every check for one domain. Throws only for input that is not a public domain. */
export async function checkDomain(input: string, deps: Deps, options: CheckOptions = {}): Promise<Report> {
  const domain = normalizeDomain(input);
  if (!domain) throw new Error("Enter a public domain name, like yourbusiness.com.");

  let hosts: string[] = [];
  const mx = await safe("mx", "Mail servers (MX)", async () => { const r = await checkMx(domain, deps); hosts = r.hosts; return r.result; });
  const provider = detectProvider(hosts);
  const receivesMail = !(mx.status === "info"); // null MX: the domain does not do email

  const [spf, dkim, dmarc, expiry, cert, extras] = await Promise.all([
    safe("spf", "Sender list (SPF)", () => checkSpf(domain, deps, provider)),
    safe("dkim", "Signature keys (DKIM)", () => checkDkim(domain, deps, provider, options.dkimSelectors)),
    safe("dmarc", "Spoofing policy (DMARC)", async () => (await checkDmarc(domain, deps)).result),
    safe("domain-expiry", "Domain registration", () => checkDomainExpiry(domain, deps)),
    safe("tls-cert", "Website certificate (HTTPS)", () => checkCertificate(domain, deps)),
    checkExtras(domain, deps).catch(() => [] as CheckResult[]),
  ]);

  const sender = senderRules(spf, dkim, dmarc);
  const checks = [mx, spf, dkim, dmarc, sender, expiry, cert, ...extras];
  if (!receivesMail) for (const c of checks) if (["dkim", "sender-rules"].includes(c.id) && c.status !== "pass") { c.status = "info"; c.severity = "none"; }
  const { score, grade } = scoreChecks(checks);
  return { domain, score, grade, checks, notChecked: NOT_CHECKED, scannedAt: deps.now().toISOString() };
}

/** Google, Yahoo and Microsoft's 2024–25 bulk-sender baseline, as far as DNS can show it. */
export function senderRules(spf: CheckResult, dkim: CheckResult, dmarc: CheckResult): CheckResult {
  const base = { id: "sender-rules", title: "Gmail / Yahoo / Outlook sender rules" };
  const parts = [spf, dkim, dmarc];
  if (parts.some((c) => c.status === "error")) return { ...base, status: "error", severity: "none", summary: "Couldn't decide, because one of SPF, DKIM or DMARC couldn't be checked.", fix: "Run the scan again." };
  const short = (c: CheckResult) => c.title.match(/\((\w+)\)/)?.[1] ?? c.id;
  const missing = parts.filter((c) => c.status === "fail").map(short);
  if (missing.length === 0 && dkim.status === "pass") return { ...base, status: "pass", severity: "none", summary: "SPF, DKIM and DMARC are all in place, which is the DNS part of the big providers' rules.", fix: "" };
  if (missing.length === 0) return { ...base, status: "warn", severity: "medium", summary: "SPF and DMARC are in place, but DKIM couldn't be confirmed, and the big providers require it.", fix: "See the DKIM check above." };
  return { ...base, status: "fail", severity: "high", summary: `Missing for the big providers' sender rules: ${missing.join(", ")}. Mail to Gmail, Yahoo and Outlook may go to spam or be rejected.`, fix: "Fix the checks above; this one passes when they do." };
}
