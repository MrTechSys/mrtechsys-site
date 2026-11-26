import type { DnsResolver, FetchLike } from "./types.ts";

const DOH = "https://cloudflare-dns.com/dns-query";
const TYPE_TXT = 16;
const TYPE_MX = 15;

interface DohAnswer { name: string; type: number; data: string }
interface DohResponse { Status: number; Answer?: DohAnswer[] }

/** Joins the quoted chunks of a TXT answer: "\"v=spf1 a\" \"-all\"" -> "v=spf1 a-all". */
export function unquoteTxt(data: string): string {
  const parts = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return data;
  return parts.map((p) => p.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

/** DNS over HTTPS through Cloudflare's resolver (JSON API, free, no key). */
export function dohResolver(fetch: FetchLike, timeoutMs = 4000): DnsResolver {
  async function query(name: string, type: "TXT" | "MX"): Promise<DohAnswer[]> {
    const url = `${DOH}?name=${encodeURIComponent(name)}&type=${type}`;
    const res = await fetch(url, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`DNS lookup for ${name} failed with HTTP ${res.status}`);
    const body = (await res.json()) as DohResponse;
    // 0 = NOERROR, 3 = NXDOMAIN (no such name): both are answers, not failures.
    if (body.Status !== 0 && body.Status !== 3) throw new Error(`DNS lookup for ${name} returned status ${body.Status}`);
    return body.Answer ?? [];
  }
  return {
    async txt(name) {
      return (await query(name, "TXT")).filter((a) => a.type === TYPE_TXT).map((a) => unquoteTxt(a.data));
    },
    async mx(name) {
      return (await query(name, "MX"))
        .filter((a) => a.type === TYPE_MX)
        .map((a) => {
          const [priority, exchange = ""] = a.data.split(/\s+/);
          return { priority: Number(priority), exchange: exchange.replace(/\.$/, "").toLowerCase() };
        })
        .sort((a, b) => a.priority - b.priority);
    },
  };
}
