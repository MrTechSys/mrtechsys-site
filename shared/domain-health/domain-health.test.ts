// Run: node --test shared/domain-health/   (Node 22.18+ runs .ts directly)
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkDomain, normalizeDomain, scoreChecks } from "./index.ts";
import { analyzeSpf, checkDkim, checkDmarc, checkSpf, detectProvider } from "./checks.ts";
import { unquoteTxt } from "./dns.ts";
import type { Deps, FetchLike } from "./types.ts";

const NOW = new Date("2026-11-26T12:00:00Z");

function fakeDeps(opts: {
  txt?: Record<string, string[]>;
  mx?: Record<string, string[]>;
  rdap?: { status: number; expires?: string };
  crt?: { status: number; entries?: { name_value: string; not_after: string }[] };
  spotter?: { status: number; entries?: { dns_names: string[]; not_after: string; revoked?: boolean }[] };
  bootstrap?: number;
  failTxt?: string[];
  calls?: string[];
}): Deps {
  const fetch: FetchLike = async (url, init) => {
    opts.calls?.push(url);
    if (!init?.headers?.["user-agent"] && !url.startsWith("https://cloudflare-dns.com/")) throw new Error(`no user-agent on ${url}`);
    if (url === "https://data.iana.org/rdap/dns.json") {
      const status = opts.bootstrap ?? 200;
      return { ok: status === 200, status, json: async () => ({ services: [[["com", "org"], ["http://insecure.test/", "https://rdap.registry.test/v1"]]] }) };
    }
    if (url.startsWith("https://api.certspotter.com/")) {
      const c = opts.spotter ?? { status: 503 };
      return { ok: c.status === 200, status: c.status, json: async () => c.entries ?? [] };
    }
    if (url.startsWith("https://rdap.registry.test/") || url.startsWith("https://rdap.org/")) {
      const r = opts.rdap ?? { status: 404 };
      return { ok: r.status === 200, status: r.status, json: async () => ({ events: r.expires ? [{ eventAction: "expiration", eventDate: r.expires }] : [] }) };
    }
    if (url.startsWith("https://crt.sh/")) {
      const c = opts.crt ?? { status: 200, entries: [] };
      return { ok: c.status === 200, status: c.status, json: async () => (c.entries ?? []).map((e) => ({ ...e, not_before: "2026-01-01T00:00:00" })) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return {
    now: () => NOW,
    fetch,
    dns: {
      async txt(name) {
        if (opts.failTxt?.includes(name)) throw new Error("timeout");
        return opts.txt?.[name] ?? [];
      },
      async mx(name) {
        return (opts.mx?.[name] ?? []).map((h, i) => ({ priority: (i + 1) * 10, exchange: h }));
      },
    },
  };
}

const GOOGLE_MX = ["aspmx.l.google.com", "alt1.aspmx.l.google.com"];
const HEALTHY = {
  txt: {
    "acme.com": ["v=spf1 include:_spf.google.com -all", "google-site-verification=abc"],
    "_spf.google.com": ["v=spf1 include:_netblocks.google.com include:_netblocks2.google.com ~all"],
    "_netblocks.google.com": ["v=spf1 ip4:35.190.247.0/24 ~all"],
    "_netblocks2.google.com": ["v=spf1 ip6:2001:4860:4000::/36 ~all"],
    "google._domainkey.acme.com": ["v=DKIM1; k=rsa; p=MIIBIjANBgkq"],
    "_dmarc.acme.com": ["v=DMARC1; p=quarantine; rua=mailto:dmarc@acme.com"],
  },
  mx: { "acme.com": GOOGLE_MX },
  rdap: { status: 200, expires: "2027-08-01T00:00:00Z" },
  spotter: { status: 200, entries: [{ dns_names: ["acme.com", "www.acme.com"], not_after: "2027-01-20T00:00:00Z" }] },
};

test("normalizeDomain accepts what people type and refuses non-public names", () => {
  assert.equal(normalizeDomain("https://www.Acme.com/contact?x=1"), "acme.com");
  assert.equal(normalizeDomain("  owner@acme.co.uk "), "acme.co.uk");
  assert.equal(normalizeDomain("acme.com:8443"), "acme.com");
  for (const bad of ["", "localhost", "192.168.1.10", "printer.local", "db.internal", "bad_domain.com", "-x.com", "a".repeat(64) + ".com"]) {
    assert.equal(normalizeDomain(bad), null, bad);
  }
});

test("unquoteTxt joins split TXT chunks", () => {
  assert.equal(unquoteTxt('"v=spf1 include:a.com " "-all"'), "v=spf1 include:a.com -all");
  assert.equal(unquoteTxt('"say \\"hi\\""'), 'say "hi"');
});

test("a healthy Google Workspace domain scores A", async () => {
  const r = await checkDomain("www.acme.com", fakeDeps(HEALTHY));
  assert.equal(r.domain, "acme.com");
  assert.equal(r.grade, "A");
  assert.equal(r.score, 100);
  const byId = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
  assert.deepEqual(byId, { mx: "pass", spf: "pass", dkim: "pass", dmarc: "pass", "sender-rules": "pass", "domain-expiry": "pass", "tls-cert": "pass", "mta-sts": "info", bimi: "info" });
  assert.equal(r.scannedAt, NOW.toISOString());
});

test("same inputs give the same report", async () => {
  const a = await checkDomain("acme.com", fakeDeps(HEALTHY));
  const b = await checkDomain("acme.com", fakeDeps(HEALTHY));
  assert.deepEqual(a, b);
});

test("a bare domain fails and gets paste-ready fixes for its provider", async () => {
  const r = await checkDomain("bare.com", fakeDeps({ mx: { "bare.com": ["bare-com.mail.protection.outlook.com"] } }));
  const spf = r.checks.find((c) => c.id === "spf")!;
  const dmarc = r.checks.find((c) => c.id === "dmarc")!;
  assert.equal(spf.status, "fail");
  assert.deepEqual(spf.record, { host: "bare.com", type: "TXT", value: "v=spf1 include:spf.protection.outlook.com -all" });
  assert.equal(dmarc.record?.host, "_dmarc.bare.com");
  assert.match(dmarc.record!.value, /^v=DMARC1; p=none;/);
  assert.equal(r.checks.find((c) => c.id === "sender-rules")!.status, "fail");
  assert.equal(r.grade, "F");
});

test("SPF: counts lookups through includes and redirect", async () => {
  const deps = fakeDeps({ txt: { "x.com": ["v=spf1 a mx include:one.com redirect=two.com"], "one.com": ["v=spf1 include:three.com -all"], "three.com": ["v=spf1 ip4:1.2.3.4 -all"], "two.com": ["v=spf1 exists:%{i}.two.com -all"] } });
  const a = await analyzeSpf("x.com", deps);
  assert.equal(a.lookups, 6); // a, mx, include:one, include:three, redirect, exists
  assert.equal(a.all, "-all"); // taken from the redirect target
});

test("SPF: the same include twice is not a loop, a real loop is", async () => {
  const dup = await analyzeSpf("d.com", fakeDeps({ txt: { "d.com": ["v=spf1 include:s.com include:t.com -all"], "s.com": ["v=spf1 include:shared.com -all"], "t.com": ["v=spf1 include:shared.com -all"], "shared.com": ["v=spf1 ip4:1.1.1.1 -all"] } }));
  assert.deepEqual(dup.errors, []);
  const loop = await analyzeSpf("l.com", fakeDeps({ txt: { "l.com": ["v=spf1 include:m.com -all"], "m.com": ["v=spf1 include:l.com -all"] } }));
  assert.match(loop.errors.join(), /loop/);
});

test("SPF failure modes", async () => {
  const spf = (rec: string[], extra: Record<string, string[]> = {}) => checkSpf("e.com", fakeDeps({ txt: { "e.com": rec, ...extra } }), null);
  assert.equal((await spf(["v=spf1 -all", "v=spf1 a -all"])).summary.includes("2 SPF records"), true);
  assert.equal((await spf(["v=spf1 +all"])).severity, "critical");
  assert.equal((await spf(["v=spf1 a"])).status, "warn");
  assert.equal((await spf(["v=spf1 include:gone.com -all"])).status, "warn");
  const many: Record<string, string[]> = {};
  const incs = Array.from({ length: 11 }, (_, i) => `include:i${i}.com`).join(" ");
  for (let i = 0; i < 11; i++) many[`i${i}.com`] = ["v=spf1 ip4:10.0.0.1 -all"];
  const over = await spf([`v=spf1 ${incs} -all`], many);
  assert.equal(over.status, "fail");
  assert.match(over.summary, /more than 10/);
});

test("DKIM: a failed lookup with no key found is 'couldn't check', not 'missing'", async () => {
  await assert.rejects(checkDkim("k.com", fakeDeps({ failTxt: ["google._domainkey.k.com"] }), null), /1 of \d+ DKIM lookups failed/);
  const r = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, failTxt: ["google._domainkey.acme.com"] }));
  assert.equal(r.checks.find((c) => c.id === "dkim")!.status, "error");
  assert.equal(r.checks.find((c) => c.id === "sender-rules")!.status, "error");
});

test("DKIM: finds keys, treats an empty p= as revoked, survives a failed probe", async () => {
  const found = await checkDkim("k.com", fakeDeps({ txt: { "selector1._domainkey.k.com": ["v=DKIM1; p=MIGf"], "s1._domainkey.k.com": ["v=DKIM1; p="] }, failTxt: ["google._domainkey.k.com"] }), null);
  assert.equal(found.status, "pass");
  assert.deepEqual((found.details as { found: string[]; revoked: string[] }).found, ["selector1"]);
  assert.deepEqual((found.details as { found: string[]; revoked: string[] }).revoked, ["s1"]);
  const none = await checkDkim("k.com", fakeDeps({}), detectProvider(GOOGLE_MX));
  assert.equal(none.status, "warn");
  assert.match(none.fix, /Google Admin console/);
});

test("DMARC policy levels", async () => {
  const d = async (rec: string) => (await checkDmarc("m.com", fakeDeps({ txt: { "_dmarc.m.com": [rec] } }))).result;
  assert.equal((await d("v=DMARC1; p=none")).status, "warn");
  assert.match((await d("v=DMARC1; p=none")).fix, /rua=/);
  assert.equal((await d("v=DMARC1; p=reject")).severity, "low");
  assert.equal((await d("v=DMARC1; p=reject; rua=mailto:a@m.com")).status, "pass");
  assert.equal((await d("v=DMARC1; p=maybe")).status, "fail");
  assert.equal((await d("v=spf1 -all")).status, "fail"); // not a DMARC record at all
});

test("expiry warnings for domains and certificates", async () => {
  const soon = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, rdap: { status: 200, expires: "2026-12-05T00:00:00Z" }, spotter: { status: 200, entries: [{ dns_names: ["*.acme.com"], not_after: "2026-12-20T00:00:00Z" }] } }));
  const exp = soon.checks.find((c) => c.id === "domain-expiry")!;
  const cert = soon.checks.find((c) => c.id === "tls-cert")!;
  assert.equal(exp.status, "fail");
  assert.match(exp.summary, /8 days/);
  assert.equal(cert.status, "warn");
  const noCert = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, spotter: { status: 200, entries: [{ dns_names: ["other.com"], not_after: "2027-06-01T00:00:00Z" }, { dns_names: ["acme.com"], not_after: "2027-06-01T00:00:00Z", revoked: true }] } }));
  assert.equal(noCert.checks.find((c) => c.id === "tls-cert")!.status, "warn");
});

test("an outside service failing marks that one check as error, not the whole scan", async () => {
  const r = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, rdap: { status: 503 }, spotter: { status: 429 }, crt: { status: 502 } }));
  assert.equal(r.checks.find((c) => c.id === "domain-expiry")!.status, "error");
  assert.equal(r.checks.find((c) => c.id === "tls-cert")!.status, "error");
  assert.equal(r.grade, "A"); // errors don't cost points
});

test("a domain that publishes null MX isn't punished for missing DKIM", async () => {
  const r = await checkDomain("parked.com", fakeDeps({ mx: { "parked.com": ["."] }, txt: { "parked.com": ["v=spf1 -all"], "_dmarc.parked.com": ["v=DMARC1; p=reject; rua=mailto:x@y.com"] } }));
  assert.equal(r.checks.find((c) => c.id === "mx")!.status, "info");
  assert.equal(r.checks.find((c) => c.id === "dkim")!.status, "info");
  assert.equal(r.checks.find((c) => c.id === "sender-rules")!.status, "info");
});

test("bad input throws a plain message", async () => {
  await assert.rejects(checkDomain("localhost", fakeDeps({})), /public domain/);
});

test("scoreChecks grade bands", () => {
  const c = (severity: "critical" | "high" | "medium") => ({ id: "x", title: "x", status: "fail" as const, severity, summary: "", fix: "" });
  assert.deepEqual(scoreChecks([]), { score: 100, grade: "A" });
  assert.deepEqual(scoreChecks([c("high")]), { score: 82, grade: "B" });
  assert.deepEqual(scoreChecks([c("critical"), c("critical"), c("critical"), c("critical")]), { score: 0, grade: "F" });
});

test("certificates: falls back to crt.sh when Cert Spotter fails", async () => {
  const calls: string[] = [];
  const r = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, calls, spotter: { status: 429 }, crt: { status: 200, entries: [{ name_value: "acme.com", not_after: "2027-03-01T00:00:00" }] } }));
  assert.equal(r.checks.find((c) => c.id === "tls-cert")!.status, "pass");
  assert.ok(calls.some((u) => u.startsWith("https://crt.sh/")));
});

test("RDAP: uses the registry from IANA's bootstrap, rdap.org if the bootstrap fails", async () => {
  const direct: string[] = [];
  await checkDomain("acme.com", fakeDeps({ ...HEALTHY, calls: direct }));
  assert.ok(direct.includes("https://rdap.registry.test/v1/domain/acme.com"));
  assert.ok(!direct.some((u) => u.startsWith("http://insecure")));
  const fallback: string[] = [];
  const r = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, bootstrap: 500, calls: fallback }));
  assert.ok(fallback.includes("https://rdap.org/domain/acme.com"));
  assert.equal(r.checks.find((c) => c.id === "domain-expiry")!.status, "pass");
});

test("DKIM not found only warns on sender rules; a known selector can be supplied", async () => {
  const txt = { ...HEALTHY.txt } as Record<string, string[]>;
  delete txt["google._domainkey.acme.com"];
  txt["corp2024._domainkey.acme.com"] = ["v=DKIM1; p=MIIB"];
  const unknown = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, txt }));
  assert.equal(unknown.checks.find((c) => c.id === "sender-rules")!.status, "warn");
  const known = await checkDomain("acme.com", fakeDeps({ ...HEALTHY, txt }), { dkimSelectors: ["corp2024", "../evil", "x".repeat(80)] });
  const dkim = known.checks.find((c) => c.id === "dkim")!;
  assert.equal(dkim.status, "pass");
  assert.ok(!(dkim.details!.probed as string[]).some((s) => s.includes("/") || s.length > 63));
  assert.equal(known.checks.find((c) => c.id === "sender-rules")!.status, "pass");
});
