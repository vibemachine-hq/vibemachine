// VM-2222: builds findings.md from parts/*.md and findings.json; run from the repo root.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const DIR = 'docs/research/bug-hunt-2026-12-22-core';
const part = (n) =>
  existsSync(`${DIR}/parts/${n}.md`) ? readFileSync(`${DIR}/parts/${n}.md`, 'utf8').trimEnd() + '\n' : '';
const all = JSON.parse(readFileSync(`${DIR}/findings.json`, 'utf8'));
const waiting = readdirSync(`${DIR}/candidates`)
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ slug: f.slice(0, -5), ...JSON.parse(readFileSync(`${DIR}/candidates/${f}`, 'utf8')) }))
  .sort((a, b) => a.priority - b.priority || a.slug.localeCompare(b.slug));
const num = (k) => Number(k.split('-')[1]);
all.sort((a, b) => a.priority - b.priority || num(a.task) - num(b.task));
const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n+/g, ' ');
const short = (r) => r.replace(`${DIR}/`, '');
const n = (p) => all.filter((f) => f.priority === p).length;
let out = part('head')
  .replace('{{COUNT}}', all.length)
  .replace('{{P1}}', n('1'))
  .replace('{{P2}}', n('2'))
  .replace('{{P3}}', n('3'))
  .replace('{{CANDIDATES}}', waiting.length);
out += `\n## Findings\n\n| Task | Prio | Area | Finding | Reproduction | Evidence |\n|---|---|---|---|---|---|\n`;
for (const f of all)
  out += `| ${f.task} | P${f.priority} | ${esc(f.area)} | ${esc(f.title)} | ${f.repro.map((r) => (r.includes('.test.ts') ? `\`${short(r)}\`` : esc(r))).join('<br>')} | ${f.artifact ? `\`${f.artifact}\`` : 'code path'} |\n`;
if (waiting.length) {
  out +=
    "\n## Proven candidates (not filed yet)\n\nEach has `candidates/<slug>.json` with every field of the task. The priority is the reviewer's.\n\n| Candidate | Prio | Finding |\n|---|---|---|\n";
  for (const f of waiting) out += `| ` + '`' + `${f.slug}` + '`' + ` | P${f.priority} | ${esc(f.title)} |\n`;
}
out += '\n## Details\n';
for (const f of all) {
  out += `\n### ${f.task} · P${f.priority} · ${f.title}\n\n`;
  if (f.regression_of) out += `- **Open path or regression of:** ${f.regression_of}\n`;
  for (const [k, l] of [
    ['impact', 'Impact'],
    ['reach', 'How it happens'],
    ['where', 'Where'],
    ['fail', 'Failing assertion'],
    ['expected', 'Expected'],
    ['fix_hint', 'Fix hint'],
    ['verification', 'Verification'],
    ['dup_check', 'Duplicate check'],
  ])
    if (f[k]) out += `- **${l}:** ${String(f[k]).replace(/\n+/g, ' ')}\n`;
}
out += '\n' + ['unconfirmed', 'suspicions-1993', 'coverage', 'recommendation'].map(part).filter(Boolean).join('\n');
writeFileSync(`${DIR}/findings.md`, out);
console.log(`${all.length} findings rendered`);
