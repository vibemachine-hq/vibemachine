#!/usr/bin/env node
// Link check of the docs (task VM-2119): every relative link and image in the tracked Markdown files (README, docs/,
// the root's *.md; research reports and design proposals are snapshots and left out) names a file of the tree, and a
// `#anchor` names a heading of its target (GitHub's slugs). External URLs are not fetched.
//
//   node scripts/docs-links.mjs [file.md…]      exit 1 and one line per broken link
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = [
  /^docs\/research\//,
  /^docs\/design\/proposals\//,
  /^internal\//,
  /(^|\/)node_modules\//,
  /^CHANGELOG\.md$/,
];

/** GitHub's heading anchor: lower case, punctuation dropped (but `-` and `_`), spaces to `-`. */
export function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The anchors of a Markdown text: headings (repeats get -1, -2, …) and explicit `<a name|id="…">`. */
export function anchors(text) {
  const out = new Set();
  const seen = new Map();
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const base = slug(h[1]);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      out.add(n ? `${base}-${n}` : base);
    }
    for (const m of line.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) out.add(m[1]);
  }
  return out;
}

/** Links of a Markdown text outside code: `[x](target)`, `![x](target)`, `<img src>`, `<source srcset>`, `href`. */
export function links(text) {
  const out = [];
  let fence = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const plain = line.replace(/`[^`]*`/g, '');
    for (const m of plain.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g))
      out.push({ target: m[1], line: i + 1 });
    for (const m of plain.matchAll(/\b(?:src|srcset|href)="([^"]+)"/g)) out.push({ target: m[1], line: i + 1 });
  });
  return out;
}

const external = (t) => /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('//');

/** Broken links of one file (path relative to the root). */
export function check(
  file,
  read = (p) => readFileSync(join(root, p), 'utf8'),
  exists = (p) => existsSync(join(root, p)),
) {
  const problems = [];
  const text = read(file);
  const cache = new Map();
  const anchorsOf = (p) => {
    if (!cache.has(p)) cache.set(p, anchors(read(p)));
    return cache.get(p);
  };
  for (const { target, line } of links(text)) {
    if (external(target)) continue;
    const [path, hash] = target.split('#');
    const decoded = decodeURIComponent(path ?? '');
    const to = decoded ? relative(root, resolve(root, dirname(file), decoded)) : file;
    if (decoded && !exists(to)) {
      problems.push(`${file}:${line}: ${target}: no such file`);
      continue;
    }
    if (hash && to.endsWith('.md') && !anchorsOf(to).has(decodeURIComponent(hash))) {
      problems.push(`${file}:${line}: ${target}: no heading #${hash} in ${to}`);
    }
  }
  return problems;
}

function trackedDocs() {
  return execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !SKIP.some((re) => re.test(f)))
    .filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2).length ? process.argv.slice(2) : trackedDocs();
  const problems = files.flatMap((f) => check(f));
  for (const p of problems) console.log(p);
  console.log(
    problems.length
      ? `Docs links: ${problems.length} broken in ${files.length} file(s).`
      : `Docs links ok: ${files.length} file(s).`,
  );
  process.exit(problems.length ? 1 : 0);
}
