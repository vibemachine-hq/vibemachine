/** Private addresses in what a `publish` step adds (task VM-3119): `git diff --unified=0` read line by line. */
import { hasAllowMarker } from '../../git/mirror-scan.js';

export const RULE_PRIVATE_ADDRESS = 'private-address';

export interface PrivateAddress {
  address: string;
  file: string;
  line: number;
  /** `*:<file>:private-address:<line>`, as an allow entry. */
  fingerprint: string;
}

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\.?\d)/g;

/** RFC 1918, carrier-grade NAT (also Tailscale's) and link-local addresses. */
function isPrivate([a, b, c, d]: readonly number[]): boolean {
  if ([a, b, c, d].some((n) => n === undefined || n > 255)) return false;
  return (
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254)
  );
}

/** The private addresses on the added lines of `diff`, without those `allow` names and lines with an allow marker. */
export function addedPrivateAddresses(diff: string, allow: readonly string[]): PrivateAddress[] {
  const fine = new Set(allow);
  const out: PrivateAddress[] = [];
  let file = '';
  let line = 0;
  /** Lines left in the current hunk: inside it a line is content, whatever it looks like. */
  let removed = 0;
  let added = 0;
  for (const text of diff.split('\n')) {
    if (removed > 0 && text.startsWith('-')) removed--;
    else if (added > 0 && text.startsWith('+')) {
      added--;
      const at = line++;
      if (hasAllowMarker(text)) continue;
      for (const m of text.slice(1).matchAll(IPV4)) {
        const fingerprint = `*:${file}:${RULE_PRIVATE_ADDRESS}:${at}`;
        if (!isPrivate(m.slice(1).map(Number)) || fine.has(m[0]) || fine.has(fingerprint)) continue;
        out.push({ address: m[0], file, line: at, fingerprint });
      }
    } else if (text.startsWith('+++ '))
      file = text
        .slice(4)
        .replace(/^"?b\//, '')
        .replace(/"?\t?$/, '');
    else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
      if (!hunk) continue;
      removed = Number(hunk[1] ?? 1);
      line = Number(hunk[2]);
      added = Number(hunk[3] ?? 1);
    }
  }
  return out;
}
