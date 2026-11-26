// Domain-health report types. One shape shared with the website scan (#4).

export type CheckStatus = "pass" | "warn" | "fail" | "info" | "error";
export type Severity = "critical" | "high" | "medium" | "low" | "none";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  severity: Severity;
  /** What we found, in plain English. */
  summary: string;
  /** What to do about it, in plain English. Empty when nothing is needed. */
  fix: string;
  /** A record the owner can paste into their DNS, when one applies. */
  record?: { host: string; type: "TXT"; value: string };
  details?: Record<string, unknown>;
}

export interface Report {
  domain: string;
  score: number;
  grade: "A" | "B" | "C" | "D" | "F";
  checks: CheckResult[];
  /** Things this scan cannot see from outside, stated so nobody reads a pass as a guarantee. */
  notChecked: string[];
  scannedAt: string;
}

/** Answers from DNS. Each lookup returns the record strings, or [] when there are none. */
export interface DnsResolver {
  txt(name: string): Promise<string[]>;
  mx(name: string): Promise<{ priority: number; exchange: string }[]>;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface Deps {
  dns: DnsResolver;
  fetch: FetchLike;
  now: () => Date;
}
