// VM-2222: run from the repo root before every commit of the hunt. This repo is public: only the report, the briefs, the
// tools, the notes and the repros of filed findings that are no security holes may be in it. Stages exactly those,
// takes everything else of the folder out of the index and prints the added lines of the texts: read them.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
const DIR = 'docs/research/bug-hunt-2026-12-22-core';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 26 });
const ls = (d) => readdirSync(`${DIR}/${d}`, { withFileTypes: true, recursive: true });
const keep = new Set(['.gitignore', 'findings.json', 'vitest.config.ts', 'repro/sanity.test.ts'].map((f) => `${DIR}/${f}`));
for (const e of readdirSync(DIR)) if (e.endsWith('.md')) keep.add(`${DIR}/${e}`);
for (const d of ['tools', 'parts']) for (const e of ls(d)) if (e.isFile()) keep.add(`${e.parentPath}/${e.name}`);
const tests = JSON.parse(readFileSync(`${DIR}/findings.json`, 'utf8'))
  .filter((f) => !f.private)
  .flatMap((f) => f.repro.map((r) => /docs\/research\/\S+?\/repro\/\S+\.test\.ts/.exec(r)?.[0]).filter(Boolean));
for (const t of new Set(tests)) {
  if (!existsSync(t)) throw new Error(`missing repro ${t}`);
  keep.add(t);
}
for (const t of keep)
  if (t.includes('/repro/'))
    for (const [, m, ext] of readFileSync(t, 'utf8').matchAll(/['"]\.\/([\w-]+)\.(js|mjs)['"]/g))
      keep.add(`${DIR}/repro/${m}.${ext === 'js' ? 'ts' : 'mjs'}`);
const drop = git('ls-files', '--', DIR).split('\n').filter((f) => f && !keep.has(f));
if (drop.length) git('rm', '-q', '--cached', '--', ...drop);
git('add', '-f', '--', ...keep);
const added = git('diff', '--cached', '-U0', '--', `${DIR}/parts`, `${DIR}/*.md`, `${DIR}/findings.json`)
  .split('\n')
  .filter((l) => l.startsWith('+') && !l.startsWith('+++') && l.length > 2);
console.log(`${keep.size} files may be public, ${drop.length} taken out; ${added.length} added text lines`);
const max = Number(process.argv[2] ?? 40);
console.log(added.slice(0, max).map((l) => l.slice(0, 210)).join('\n'));
