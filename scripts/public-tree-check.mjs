// Public-tree deny-list check (task VM-57, decision 68): fails when a value that must not be published reappears in
// the repo — a personal email, the private LAN range or host names of a real installation, paths of private tooling.
// Usage:
//   node scripts/public-tree-check.mjs [paths...]   scans every tracked and untracked-not-ignored file (or the paths)
//   node scripts/public-tree-check.mjs --hash <list.txt> [--salt <hex>]
//                                                   prints the hashed deny-list JSON for a plain list
//                                                   (lines `label | value`, `#` comments) to stdout
// The deny-list is stored only as salted SHA-256 hashes (scripts/public-tree-denylist.json), so the check does not
// publish what it protects; the plain list lives in the maintainers' private repo. A hit prints `file:line label`,
// never the value. A deliberate mention can carry `public-tree: allow` on its line.
//
// Matching: every run of characters from [A-Za-z0-9 . / @ : _ - % +] is a token; it is split at the separators
// `. / @ : _ -` (kept as parts), and every contiguous slice of up to MAX_PARTS parts is lower-cased and hashed. A
// denied value is therefore found as a whole word, address prefix (`10.0.1.`), host name, email or path segment run,
// whatever surrounds it (`ssh://git@host.example:2222/…`), but not inside a longer word (`xhost.example` ≠ `host.example`
// unless the value starts at a separator).
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOW_MARKER = 'public-tree: allow';
export const DENYLIST_FILE = 'scripts/public-tree-denylist.json';
const TOKEN = /[A-Za-z0-9._%+@/:-]+/g;
const SEPARATOR = /([./@:_-])/;
const MAX_PARTS = 15;
const MAX_BYTES = 2 * 1024 * 1024;

/** Salted SHA-256 of a lower-cased candidate (hex). */
export function hashValue(salt, value) {
  return createHash('sha256').update(`${salt}\n${value.toLowerCase()}`).digest('hex');
}

/** Every candidate string of a token: contiguous slices of its parts (separators are parts of their own). */
export function candidates(token) {
  const parts = token.split(SEPARATOR).filter((p) => p !== '');
  const out = new Set();
  for (let i = 0; i < parts.length; i++) {
    let acc = '';
    for (let j = i; j < parts.length && j - i < MAX_PARTS; j++) {
      acc += parts[j];
      out.add(acc.toLowerCase());
    }
  }
  return out;
}

/**
 * Builds a matcher from the deny-list JSON `{ salt, entries: [{ label, sha256 }] }`.
 * @returns {(text: string) => { line: number, label: string }[]}
 */
export function denyMatcher(denylist) {
  const byHash = new Map(denylist.entries.map((e) => [e.sha256, e.label]));
  const cache = new Map();
  const labelOf = (cand) => {
    let v = cache.get(cand);
    if (v === undefined) {
      v = byHash.get(hashValue(denylist.salt, cand)) ?? null;
      cache.set(cand, v);
    }
    return v;
  };
  return (text) => {
    const hits = [];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes(ALLOW_MARKER)) continue;
      const labels = new Set();
      for (const [token] of line.matchAll(TOKEN)) {
        for (const cand of candidates(token)) {
          const label = labelOf(cand);
          if (label) labels.add(label);
        }
      }
      for (const label of labels) hits.push({ line: i + 1, label });
    }
    return hits;
  };
}

/** Parses a plain deny-list (`label | value` per line, `#` comments, blank lines ignored). */
export function parsePlainList(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const bar = line.indexOf('|');
    if (bar < 0) throw new Error(`deny-list line without "label | value": ${line.slice(0, 3)}…`);
    const label = line.slice(0, bar).trim();
    const value = line.slice(bar + 1).trim();
    if (!label || !value) throw new Error('deny-list line with an empty label or value');
    if (candidates(value).size === 0 || value.match(TOKEN)?.[0] !== value) {
      throw new Error(`deny-list value of "${label}" is not a single token (letters, digits, . / @ : _ - % +)`);
    }
    out.push({ label, value });
  }
  return out;
}

/** The hashed deny-list JSON for a plain list. */
export function hashList(items, salt = randomBytes(16).toString('hex')) {
  return {
    $comment:
      'Public-tree deny-list (task VM-57): salted SHA-256 of values that must not be published. Regenerate with ' +
      '`node scripts/public-tree-check.mjs --hash <private list>`; see CONTRIBUTING.md.',
    salt,
    entries: items.map(({ label, value }) => ({ label, sha256: hashValue(salt, value) })),
  };
}

/** Scans files; returns hits `{ file, line, label }` (file relative to root). Binary and huge files are skipped. */
export function scanFiles(root, files, match, skip = new Set()) {
  const hits = [];
  for (const abs of files) {
    const file = relative(root, abs).split(sep).join('/');
    if (skip.has(file)) continue;
    let buf;
    try {
      if (!statSync(abs).isFile() || statSync(abs).size > MAX_BYTES) continue;
      buf = readFileSync(abs);
    } catch {
      continue; // deleted, unreadable or a dangling symlink
    }
    if (buf.includes(0)) continue;
    for (const hit of match(buf.toString('utf8'))) hits.push({ file, ...hit });
  }
  return hits;
}

function repoFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(out.split('\0').filter(Boolean))].map((f) => join(root, f));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  if (args[0] === '--hash') {
    if (!args[1]) {
      console.error('usage: node scripts/public-tree-check.mjs --hash <list.txt> [--salt <hex>]');
      process.exit(2);
    }
    const saltAt = args.indexOf('--salt');
    const items = parsePlainList(readFileSync(args[1], 'utf8'));
    const json = hashList(items, saltAt > 0 ? args[saltAt + 1] : undefined);
    process.stdout.write(`${JSON.stringify(json, null, 2)}\n`);
    process.exit(0);
  }
  const listFile = join(root, DENYLIST_FILE);
  if (!existsSync(listFile)) {
    console.error(`Public-tree check: ${DENYLIST_FILE} is missing`);
    process.exit(1);
  }
  const denylist = JSON.parse(readFileSync(listFile, 'utf8'));
  const files = args.length > 0 ? args.map((p) => resolve(p)) : repoFiles(root);
  const started = Date.now();
  const hits = scanFiles(root, files, denyMatcher(denylist), new Set([DENYLIST_FILE]));
  if (hits.length > 0) {
    console.error(`Public-tree check failed — ${hits.length} denied value(s) in the public tree:`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.label}`);
    console.error(
      'Replace them with neutral examples (gitea.example.com, 10.0.1.x, 192.0.2.x) or move the file to the private ' +
        `repo; a deliberate generic mention can carry "${ALLOW_MARKER}" on its line (see CONTRIBUTING.md).`,
    );
    process.exit(1);
  }
  console.log(
    `Public-tree check ok: ${files.length} file(s), ${denylist.entries.length} denied value(s), ${Date.now() - started} ms.`,
  );
}
