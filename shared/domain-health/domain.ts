/**
 * Turns what a person types ("https://www.Example.com/contact") into a bare domain ("example.com").
 * Returns null for anything that is not a public hostname, including IP addresses and single labels.
 */
export function normalizeDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  if (!s) return null;
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0];
  s = s.replace(/:\d+$/, "").replace(/\.$/, "");
  if (s.startsWith("www.")) s = s.slice(4);
  if (s.length > 253) return null;
  const labels = s.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  if (/^\d+$/.test(labels[labels.length - 1])) return null; // an IPv4 address
  const tld = labels[labels.length - 1];
  if (["local", "internal", "localhost", "lan", "home", "corp", "test", "invalid", "example"].includes(tld)) return null;
  return s;
}
