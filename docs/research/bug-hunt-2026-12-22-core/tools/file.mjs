// VM-2222: run from the repo root. A candidate is candidates/<slug>.json (fields: reviewer-brief.md).
// file.mjs check <slug>...  : runs the repros, shows how they fail, and the closest existing tasks (no writes)
// file.mjs file <slug>...   : needs `verification` in the candidate (your own second read); attaches the log, files the
//                             task as BACKLOG (owner decision 2026-12-22), moves the candidate into findings.json
import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const DIR = 'docs/research/bug-hunt-2026-12-22-core';
const STORE = `${DIR}/findings.json`;
const [cmd, ...slugs] = process.argv.slice(2);
const sh = (bin, args, opts = {}) =>
  new Promise((res) =>
    execFile(bin, args, { encoding: 'utf8', maxBuffer: 1 << 26, ...opts }, (e, stdout, stderr) =>
      res({ status: e ? (e.code ?? 1) : 0, stdout, stderr }),
    ),
  );
/** Runs fn over the items, at most n at a time, results in order. */
async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}
const load = (s) => {
  const r = { ...JSON.parse(readFileSync(`${DIR}/candidates/${s}.json`, 'utf8')), slug: s };
  r.repro = (Array.isArray(r.repro) ? r.repro : [r.repro]).filter(Boolean);
  r.paths = (Array.isArray(r.paths) ? r.paths : String(r.paths ?? '').split(/[,\s]+/)).filter(Boolean);
  r.priority = String(r.priority);
  return r;
};
const tests = (f) => f.repro.map((x) => (/(docs\/research\/\S+\.test\.ts)/.exec(x) ?? [])[1]).filter(Boolean);
const clean = (s) => stripVTControlCharacters(s);
async function run(files) {
  if (!files.length) return;
  await sh(`${DIR}/tools/vt.sh`, files, { env: { ...process.env, VT_LINES: '5' } });
}
const logOf = (t) => `/tmp/hunt/logs/${t.split('/').pop().replace('.test.ts', '')}.log`;
const all = slugs.map(load);
if (cmd === 'check') {
  const [, near] = await Promise.all([
    run([...new Set(all.flatMap(tests))]),
    // --all includes the open tasks: one search per candidate.
    pool(all, 6, (f) => sh('vibem', ['task', 'similar', f.title, '-n', '4', '--all'])),
  ]);
  for (const [k, f] of all.entries()) {
    console.log(`\n##### ${f.slug}  P${f.priority}  ${f.title}`);
    for (const t of tests(f)) {
      const log = clean(readFileSync(logOf(t), 'utf8'));
      const errs = [...log.matchAll(/^(\w*Error: .*)$/gm)].map((m) => m[1].slice(0, 260));
      console.log(
        `  ${t.split('/').pop()}: ${(/Tests {2}.*/.exec(log) ?? ['no tests'])[0]}\n    ${[...new Set(errs)].join('\n    ')}`,
      );
    }
    const o = near[k].stdout.trim().split('\n').slice(0, 4);
    console.log(`  similar:\n    ${o.map((l) => l.slice(0, 190)).join('\n    ')}`);
  }
} else if (cmd === 'file') {
  const store = existsSync(STORE) ? JSON.parse(readFileSync(STORE, 'utf8')) : [];
  await pool(all, 4, async (f) => {
    if (store.some((x) => x.slug === f.slug)) {
      console.log(`${f.slug}: already filed`);
      return;
    }
    if (!f.verification) {
      console.log(`${f.slug}: no verification verdict, not filed`);
      return;
    }
    const ts = tests(f);
    let evidence = '';
    if (ts.length) {
      const bundle = `/tmp/hunt/logs/evidence-${f.slug}.log`;
      writeFileSync(bundle, ts.map((t) => `##### ${t}\n${clean(readFileSync(logOf(t), 'utf8'))}`).join('\n'));
      const a = await sh('vibem', [
        'artifact',
        'add',
        bundle,
        '--task',
        'VM-2222',
        '--kind',
        'test_report',
        '--name',
        `repro-${f.slug}.log`,
        '--json',
      ]);
      if (a.status !== 0) {
        console.log(`${f.slug}: artifact failed: ${a.stderr.slice(0, 300)}`);
        process.exitCode = 1;
        return;
      }
      evidence = JSON.parse(a.stdout).id ?? '';
    }
    const cmdline = ts.length ? `    VIBEM_TEST_WORKERS=1 pnpm exec vitest run -c ${DIR}/vitest.config.ts <file>` : '';
    const body = [
      `Area: ${f.area}`,
      ...(f.regression_of ? [`Open path of (or regression of) ${f.regression_of}.`] : []),
      '',
      `**Symptom.** ${f.impact}`,
      '',
      ts.length
        ? `**Repro** (asserts the correct behaviour, so it fails while the bug exists):\n${f.repro.map((r) => (r.includes('.test.ts') ? `- \`${r}\`` : `- ${r}`)).join('\n')}\n\n${cmdline}`
        : `**Repro.** ${f.repro.join('\n')}`,
      ...(f.fail ? ['', `Failing assertion: ${f.fail}`] : []),
      '',
      `**How it happens.** ${f.reach}`,
      '',
      `**Where.** ${f.where}`,
      '',
      `**Expected.** ${f.expected}`,
      '',
      `**Fix hint.** ${f.fix_hint}`,
      '',
      `**Verification** (second read before filing). ${f.verification}`,
      '',
      `**Evidence.** ${evidence ? `Test log artifact ${evidence} (task VM-2222).` : ''} ${f.evidence && f.evidence !== 'none' ? `Live: ${f.evidence}.` : ''} Duplicate check: ${f.dup_check}`,
      '',
      `Found by VM-2222 (core bug hunt 2026-12-22, \`${DIR}/findings.md\`, \`${f.slug}\`). Filed as backlog: the owner reviews the list first. When fixed, move the repro into a regression test next to the changed code.`,
    ].join('\n');
    const bodyFile = `/tmp/hunt/logs/body-${f.slug}.md`;
    writeFileSync(bodyFile, body);
    const args = [
      'task',
      'add',
      f.title.slice(0, 195),
      '-d',
      `@${bodyFile}`,
      '--type',
      'bug',
      '--priority',
      f.priority,
      '--milestone',
      'M30',
      '--label',
      'bug-hunt',
      '--mode',
      'dev',
      '--backlog',
      '--not-duplicate',
      '--acc',
      `${f.expected.slice(0, 380)}`,
      '--acc',
      'The repro named in the description passes, as a regression test next to the changed code.',
      '--json',
    ];
    if (f.size) args.push('--size', f.size);
    if (f.paths.length) args.push('--paths', f.paths.join(','));
    const t = await sh('vibem', args);
    if (t.status !== 0) {
      console.log(`${f.slug}: task add failed (${t.status}): ${(t.stderr || t.stdout).slice(0, 600)}`);
      process.exitCode = 1;
      return;
    }
    const task = JSON.parse(t.stdout);
    console.log(`${f.slug}: ${task.key} P${task.priority} ${task.status} evidence ${evidence}`);
    store.push({ slug: f.slug, task: task.key, artifact: evidence, ...f, repro: f.repro });
    writeFileSync(STORE, JSON.stringify(store, null, 1) + '\n');
    rmSync(`${DIR}/candidates/${f.slug}.json`);
  });
} else {
  console.log('check|file <slug>...');
  process.exit(2);
}
