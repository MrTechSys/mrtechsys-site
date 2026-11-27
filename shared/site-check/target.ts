// shared/site-check/target.ts
/**
 * What a visitor may ask the website check to scan: a public website name on a standard port. The scan runner checks
 * again (and resolves DNS, which this site can't do safely); this only catches the obvious cases early with a clear
 * message. Mirrors validateTarget in the site-scan repository (src/runner/guard.ts).
 */

export interface Target { url: string; host: string }

const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp|home|test|example|invalid|onion)$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** "Acme.com", "www.acme.com/about", "http://acme.com" → { url: "https://acme.com/", host: "acme.com" }, or null. */
export function normalizeTarget(input: unknown): Target | null {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!s || s.length > 2000) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '80' && u.port !== '443') return null;
  const hostname = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname.includes('.') || hostname.startsWith('[') || IPV4.test(hostname) || LOCAL_SUFFIX.test(hostname)) return null;
  if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.split('.').some((l) => !l || l.length > 63 || l.startsWith('-') || l.endsWith('-'))) return null;
  // Only hash routes (#/about) mean something to the scanner; other fragments are dropped.
  if (!/^#!?\/./.test(u.hash)) u.hash = '';
  u.hostname = hostname;
  return { url: u.href, host: hostname.replace(/^www\./, '') };
}
