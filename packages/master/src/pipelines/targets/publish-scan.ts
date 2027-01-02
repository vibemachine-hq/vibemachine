/** What a `publish` step adds to the destination (task VM-3119): `git diff --unified=0` read line by line. */
import { hasAllowMarker } from '../../git/mirror-scan.js';

export const RULE_PRIVATE_ADDRESS = 'private-address';
export const RULE_KNOWN_SECRET = 'known-secret';

interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export interface AddedFinding {
  file: string;
  line: number;
  /** `*:<file>:<rule>:<line>`, as an allow entry. */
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

/** The added lines of `diff`, without those with an inline allow marker. */
function* addedLines(diff: string): Generator<AddedLine> {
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
      if (!hasAllowMarker(text)) yield { file, line: at, text: text.slice(1) };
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
}

const fingerprintOf = (at: AddedLine, rule: string) => `*:${at.file}:${rule}:${at.line}`;

/** The private addresses on the added lines of `diff`, without those `allow` names (the address or its fingerprint). */
export function addedPrivateAddresses(diff: string, allow: readonly string[]): (AddedFinding & { address: string })[] {
  const fine = new Set(allow);
  const out: (AddedFinding & { address: string })[] = [];
  for (const at of addedLines(diff)) {
    const fingerprint = fingerprintOf(at, RULE_PRIVATE_ADDRESS);
    if (fine.has(fingerprint)) continue;
    for (const m of at.text.matchAll(IPV4)) {
      if (!isPrivate(m.slice(1).map(Number)) || fine.has(m[0])) continue;
      out.push({ address: m[0], file: at.file, line: at.line, fingerprint });
    }
  }
  return out;
}

/**
 * The added lines `redact` changes: they hold a value of the vault or a token shape it masks. The owner would see
 * `[REDACTED]` in the diff while the value itself is pushed.
 */
export function addedSecrets(diff: string, allow: readonly string[], redact: (text: string) => string): AddedFinding[] {
  const fine = new Set(allow);
  const out: AddedFinding[] = [];
  for (const at of addedLines(diff)) {
    const fingerprint = fingerprintOf(at, RULE_KNOWN_SECRET);
    if (!fine.has(fingerprint) && redact(at.text) !== at.text) out.push({ file: at.file, line: at.line, fingerprint });
  }
  return out;
}
