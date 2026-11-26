// Secret scan of recorded fixtures and staged files (task 242, SECURITY.md gap G10).
// Usage: node scripts/secret-scan.mjs [--staged] [paths...]
//   no arguments  scans every fixture/recording directory under packages/*/ (see `fixtureDirs`)
//   --staged      additionally scans the files staged in git (`git diff --cached --name-only`)
//   paths         scans these files/directories instead of the fixture directories
// Exits 1 on a hit and prints `file:line pattern-name masked-value` — never the value itself.
//
// Allowlist for known-fake test values: put `secret-scan: allow` on the line (a comment in code), or add an entry to
// scripts/secret-scan-allowlist.json ({ path, pattern?, reason }) for files that cannot hold comments (JSONL fixtures).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Secret shapes. Keep in sync with `SECRET_PATTERNS` in packages/shared/src/redact.ts (re-exported by
 * packages/master/src/redact.ts); duplicated here because this plain-Node script runs without a build.
 * scripts/secret-scan.test.mjs checks that every sample caught here is also redacted by the `Redactor`.
 * A pattern with a capture group masks only the text after the group (the group is the key/prefix, not the secret).
 */
export const PATTERNS = [
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{8,}/g },
  { name: 'openai-key', re: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: 'vibem-token', re: /\bvbm_[A-Za-z0-9_-]{16,}/g },
  // Unlike redact.ts, the legacy shape needs an upper-case letter or digit so `vibem_*` metric names don't match.
  { name: 'vibem-legacy-token', re: /\bvibem_(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{16,}/g },
  { name: 'bearer', re: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: 'hex-token', re: /(\b(?:token|access_token|password|passwd|secret)["']?\s*[=:]\s*["']?)[0-9a-f]{40}\b/gi },
  { name: 'hex-token', re: /(\btoken\s+)[0-9a-f]{40}\b/gi },
  { name: 'url-password', re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi },
  { name: 'env-secret', re: /(\b[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY)\s*=\s*["']?)[^\s'"]{8,}/g },
];

/** Values that are references or already redacted, not secrets: `[REDACTED]`, `$VAR`, `${x}`, `<token>`, `{{x}}`. */
const PLACEHOLDER = /^[[$<{%]/;

export const ALLOW_MARKER = 'secret-scan: allow';

/** Directory names that hold recorded or hand-written fixtures. */
const FIXTURE_DIR_NAMES = new Set(['fixtures', '__fixtures__', 'recordings']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const MAX_BYTES = 2 * 1024 * 1024;

/** Masks a secret: the first 4 characters, then its length — enough to find it, useless to an attacker. */
export function mask(value) {
  return `${value.slice(0, 4)}… (${value.length} chars)`;
}

/**
 * Scans one text. Returns hits `{ line, pattern, masked }`; lines carrying the allow marker are skipped.
 * @param {string} text
 */
export function scanText(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes(ALLOW_MARKER)) continue;
    for (const { name, re } of PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        const secret = typeof m[1] === 'string' && m[0].startsWith(m[1]) ? m[0].slice(m[1].length) : m[0];
        if (PLACEHOLDER.test(secret)) continue;
        hits.push({ line: i + 1, pattern: name, masked: mask(secret) });
      }
    }
  }
  return hits;
}

/** Converts an allowlist path (`*` within a segment, `**` across segments) to a RegExp. */
function globToRegExp(glob) {
  const src = glob
    .split('**')
    .map((part) =>
      part
        .split('*')
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]*'),
    )
    .join('.*');
  return new RegExp(`^${src}$`);
}

/**
 * @param {{ path: string, pattern?: string }[]} allowlist
 * @returns {(file: string, pattern: string) => boolean}
 */
export function allowMatcher(allowlist) {
  const entries = allowlist.map((e) => ({ re: globToRegExp(e.path), pattern: e.pattern }));
  return (file, pattern) => entries.some((e) => e.re.test(file) && (!e.pattern || e.pattern === pattern));
}

/** Every fixture/recording directory below `root/packages/*` (recursive, skipping node_modules/dist). */
export function fixtureDirs(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (FIXTURE_DIR_NAMES.has(entry.name)) out.push(full);
      else walk(full);
    }
  };
  const packages = join(root, 'packages');
  if (existsSync(packages)) walk(packages);
  return out;
}

function listFiles(path) {
  const st = statSync(path);
  if (st.isFile()) return [path];
  if (!st.isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => !SKIP_DIRS.has(e.name))
    .flatMap((e) => listFiles(join(path, e.name)));
}

/**
 * Scans files and returns hits `{ file, line, pattern, masked }` (file relative to `root`, `/`-separated).
 * Binary and very large files are skipped.
 */
export function scanFiles(root, files, isAllowed = () => false) {
  const hits = [];
  for (const abs of files) {
    const file = relative(root, abs).split(sep).join('/');
    let buf;
    try {
      if (statSync(abs).size > MAX_BYTES) continue;
      buf = readFileSync(abs);
    } catch {
      continue; // deleted or unreadable
    }
    if (buf.includes(0)) continue; // binary
    for (const hit of scanText(buf.toString('utf8'))) {
      if (!isAllowed(file, hit.pattern)) hits.push({ file, ...hit });
    }
  }
  return hits;
}

function stagedFiles(root) {
  const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  return out
    .split('\0')
    .filter(Boolean)
    .map((f) => join(root, f));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const staged = args.includes('--staged');
  const paths = args.filter((a) => a !== '--staged');
  const targets = paths.length > 0 ? paths.map((p) => resolve(p)) : fixtureDirs(root);
  const files = new Set(targets.filter((p) => existsSync(p)).flatMap(listFiles));
  if (staged) for (const f of stagedFiles(root)) if (existsSync(f)) files.add(f);
  const allowFile = join(root, 'scripts/secret-scan-allowlist.json');
  const allowlist = existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')).allow : [];
  const hits = scanFiles(root, [...files], allowMatcher(allowlist));
  if (hits.length > 0) {
    console.error(`Secret scan failed — ${hits.length} secret-looking value(s):`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.pattern}  ${h.masked}`);
    console.error(
      `Remove the value, or for a known-fake test value add "${ALLOW_MARKER}" on the line or an entry to ` +
        'scripts/secret-scan-allowlist.json (see CONTRIBUTING.md).',
    );
    process.exit(1);
  }
  console.log(`Secret scan ok: ${files.size} file(s)${staged ? ' (fixtures + staged)' : ''}.`);
}
