// VM-2222: builds findings.md from parts/*.md and findings.json; run from the repo root.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
const DIR = 'docs/research/bug-hunt-2026-12-22-core';
const part = (n) =>
  existsSync(`${DIR}/parts/${n}.md`) ? readFileSync(`${DIR}/parts/${n}.md`, 'utf8').trimEnd() + '\n' : '';
const all = JSON.parse(readFileSync(`${DIR}/findings.json`, 'utf8'));
const waiting = ['candidates', 'private']
  .filter((d) => existsSync(`${DIR}/${d}`))
  .flatMap((d) => readdirSync(`${DIR}/${d}`).filter((f) => f.endsWith('.json') && !f.startsWith('findings-')))
  .map((f) => ({ slug: f.slice(0, -5) }));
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
  out += `| ${f.task} | P${f.priority} | ${esc(f.area)} | ${esc(f.title)} | ${f.repro.map((r) => (r.includes('.test.ts') ? `\`${short(r)}\`` : esc(r))).join('<br>')} | ${f.private ? 'in the task' : f.artifact ? `\`${f.artifact}\`` : 'code path'} |\n`;
// Never the titles: a candidate may be an open security hole until its second read, and this repo is public.
if (waiting.length)
  out += `\n## Candidates not filed yet\n\n${waiting.length} candidates wait for their second read (newest snapshot artifact of VM-2222).\n`;
out += '\n## Details\n';
for (const f of all.filter((x) => !x.private)) {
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
// Coverage per area: the counts, then the reviewers' own "Read …" and "Not reached" sections (their leads stay in the notes).
const AREAS = {
  acct: 'Accounts, models, limits',
  node: 'Node runtime',
  inst: 'Install, macOS, release scripts',
  sched: 'Scheduler, tasks, lanes',
  run: 'Run lifecycle',
  git: 'Git, merges, webhooks',
  integ: 'Pipelines, integrations, secrets',
  rights: 'Rights, inbox, events',
  data: 'Config, data, import and export',
  cli: 'CLI and node service',
  rst: 'Restarts and reconnects (second run)',
  nrt: 'Node containers, workspace, files (second run)',
  pipe: 'Pipeline targets, registry, MCP (second run)',
  nsvc: "The master's node service (third run)",
  hook: 'Webhooks, provider sync, git proxy (second run)',
  plc: 'Placement, resources, parallel runs (second run)',
  mdl: 'Models, usage, account rotation (second run)',
  rapi: 'API rights and answers (third run)',
  mig: 'Migrations, backups, retention, memory (third run)',
  gchat: 'Controller chats, follow-ups, inbox (third run)',
  clib: 'CLI, second part (third run)',
  rel: 'Releases, updates, native install (third run)',
  chan: 'Notifications, registry adapters, CI, poller (fifth run)',
  nodb: 'Node runtime, second part (fifth run)',
  apib: 'API rights, proxies, live events (fifth run)',
  repo: 'Repositories, schedules, memory, history (fifth run)',
  prov: 'Hosted git providers, built-in registry, trackers (fifth run)',
  step: 'Pipelines at a restart, leases, chat extras (fifth run)',
};
const area = (slug) => (slug.startsWith('lead-') ? 'git' : slug.split('-')[0]);
let cov = '\n| Area | Filed | Waiting for a second read | Leads and notes |\n|---|---|---|---|\n';
let lists = '';
for (const [id, name] of Object.entries(AREAS)) {
  if (!existsSync(`${DIR}/parts/notes/${id}-notes.md`)) continue;
  const filed = all.filter((f) => area(f.slug) === id).map((f) => f.task);
  cov += `| ${name} | ${filed.join(', ') || 'none'} | ${waiting.filter((f) => area(f.slug) === id).length} | \`parts/notes/${id}-notes.md\` |\n`;
  lists += `\n### ${name}\n`;
  const notes = `${DIR}/parts/notes/${id}-notes.md`;
  for (const s of (existsSync(notes) ? readFileSync(notes, 'utf8') : '').split(/^## /m).slice(1)) {
    const [title, ...body] = s.split('\n');
    if (/^(Read|Reviewed|Refuted|Not reached)/.test(title)) lists += `\n**${title.trim()}**\n\n${body.join('\n').trim()}\n`;
  }
}
out +=
  '\n' + ['unconfirmed', 'suspicions-1993', 'coverage'].map(part).join('\n') + cov + lists + '\n' + part('recommendation');
writeFileSync(`${DIR}/findings.md`, out);
console.log(`${all.length} findings rendered`);
