// VM-2222: run from the repo root. A candidate is candidates/<slug>.json (fields: reviewer-brief.md).
// file.mjs check <slug>...  : runs the repros, shows how they fail, and the closest existing tasks (no writes)
// file.mjs file <slug>...   : needs `verification` in the candidate (your own second read); attaches the log, files the
//                             task as BACKLOG (owner decision 2026-12-22), moves the candidate into findings.json
// file.mjs merge <new slug> "<title>" <slug>... : small defects of one component become one candidate (numbered parts)
// file.mjs hide <slug>...   : an open security hole: moves the candidate and its repros to private/ (never committed,
//                             this repo is public) and keeps a copy as artifacts on VM-2222. `file` then attaches the
//                             repros to the new task and leaves only a neutral line in findings.json.
import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const DIR = 'docs/research/bug-hunt-2026-12-22-core';
const STORE = `${DIR}/findings.json`;
const [cmd, ...slugs] = process.argv.slice(2);
const merged = cmd === 'merge' ? slugs.splice(0, 2) : [];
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
  const hidden = existsSync(`${DIR}/private/${s}.json`);
  const r = { ...JSON.parse(readFileSync(`${DIR}/${hidden ? 'private' : 'candidates'}/${s}.json`, 'utf8')), slug: s };
  r.private = hidden;
  r.repro = (Array.isArray(r.repro) ? r.repro : [r.repro]).filter(Boolean);
  // Some hunters write only steps: the test named after the candidate is its repro all the same.
  const own = `${DIR}/${hidden ? 'private' : 'repro'}/${s}.test.ts`;
  if (!r.repro.some((x) => x.includes('.test.ts')) && existsSync(own)) r.repro.unshift(own);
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
/** The repro files of a candidate with the helpers they import from their own folder. */
const sources = (f) => {
  const out = new Set(tests(f));
  for (const t of out)
    for (const [, m] of readFileSync(t, 'utf8').matchAll(/from '\.\/([\w-]+)\.js'/g))
      out.add(`${t.slice(0, t.lastIndexOf('/'))}/${m}.ts`);
  return [...out];
};
const all = slugs.map(load);
if (cmd === 'merge') {
  const [slug, title] = merged;
  if (all.some((f) => f.verdict !== 'confirmed')) throw new Error('only confirmed candidates can be merged');
  if (new Set(all.map((f) => f.private)).size > 1) throw new Error('private and public candidates do not mix');
  const dir = all[0].private ? 'private' : 'candidates';
  const parts = (k) => all.map((f, i) => `\n${i + 1}. ${String(f[k] ?? '').trim()}`).join('');
  const out = { title, area: all[0].area, priority: all.map((f) => f.priority).sort()[0], size: 'M', verdict: 'confirmed' };
  for (const k of ['impact', 'reach', 'where', 'fail', 'expected', 'fix_hint', 'verification', 'dup_check']) out[k] = parts(k);
  out.repro = [...new Set(all.flatMap((f) => f.repro))];
  out.paths = [...new Set(all.flatMap((f) => f.paths))];
  out.regression_of = [...new Set(all.map((f) => f.regression_of).filter(Boolean))].join(', ');
  out.evidence = [...new Set(all.map((f) => f.evidence).filter((e) => e && e !== 'none'))].join('; ') || 'none';
  out.acceptance = all.map((f) => String(f.expected).slice(0, 380));
  for (const f of all) rmSync(`${DIR}/${dir}/${f.slug}.json`);
  writeFileSync(`${DIR}/${dir}/${slug}.json`, JSON.stringify(out, null, 2) + '\n');
  console.log(`${dir}/${slug}.json P${out.priority}: ${all.length} parts, ${out.repro.length} repro files`);
} else if (cmd === 'hide') {
  mkdirSync(`${DIR}/private`, { recursive: true });
  for (const f of all.filter((x) => !x.private)) {
    const files = sources(f);
    for (const t of files) {
      const to = t.replace('/repro/', '/private/');
      if (t !== to) copyFileSync(t, to);
      if (t.endsWith('.test.ts') && t !== to) rmSync(t);
    }
    const json = readFileSync(`${DIR}/candidates/${f.slug}.json`, 'utf8').replaceAll(`${DIR}/repro/`, `${DIR}/private/`);
    writeFileSync(`${DIR}/private/${f.slug}.json`, json);
    rmSync(`${DIR}/candidates/${f.slug}.json`);
    await pool([`${DIR}/private/${f.slug}.json`, ...files.map((t) => t.replace('/repro/', '/private/'))], 4, async (a) => {
      const r = await sh('vibem', ['artifact', 'add', a, '--task', 'VM-2222', '--json']);
      console.log(`${f.slug}: ${a.split('/').pop()} ${r.status === 0 ? JSON.parse(r.stdout).id : r.stderr.slice(0, 200)}`);
    });
  }
} else if (cmd === 'check') {
  const [, near] = await Promise.all([
    // NO_RUN=1 reads the logs of the last runs (a second reader has just run them).
    process.env.NO_RUN ? null : run([...new Set(all.flatMap(tests))]),
    // --all includes the open tasks: one search per candidate.
    pool(all, 6, (f) => sh('vibem', ['task', 'similar', f.title, '-n', '4', '--all'])),
  ]);
  for (const [k, f] of all.entries()) {
    console.log(`\n##### ${f.slug}  P${f.priority}  ${f.title}`);
    for (const t of tests(f)) {
      const log = clean(readFileSync(logOf(t), 'utf8'));
      const errs = [...log.matchAll(/^(\w*Error: .*)$/gm)].map((m) => m[1].slice(0, 130));
      console.log(
        `  ${t.split('/').pop()}: ${(/Tests {2}.*/.exec(log) ?? ['no tests'])[0]}\n    ${[...new Set(errs)].slice(0, 2).join('\n    ')}`,
      );
    }
    const o = near[k].stdout.trim().split('\n').slice(0, 2);
    console.log(`  similar:\n    ${o.map((l) => l.slice(0, 120)).join('\n    ')}`);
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
    // Only what fails on an assertion in its last run is filed; the log is of the test as it is now.
    const weak = ts.find((t) => !existsSync(logOf(t)) || !/^\s*AssertionError/m.test(clean(readFileSync(logOf(t), 'utf8'))));
    if (weak || (f.verdict && f.verdict !== 'confirmed')) {
      console.log(`${f.slug}: not filed, ${weak ? `no failed assertion in the log of ${weak}` : `verdict ${f.verdict}`}`);
      return;
    }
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
    const note = `Kept out of the public repo until the fix is out: the files are attached to this task. Put them into \`${DIR}/private/\` (git ignores it) to run them.`;
    const cmdline = ts.length ? `    VIBEM_TEST_WORKERS=1 pnpm exec vitest run -c ${DIR}/vitest.config.ts <file>` : '';
    const body = [
      `Area: ${f.area}`,
      ...(f.regression_of ? [`Open path of (or regression of) ${f.regression_of}.`] : []),
      '',
      `**Symptom.** ${f.impact}`,
      '',
      ts.length
        ? `**Repro** (asserts the correct behaviour, so it fails while the bug exists):\n${f.repro.map((r) => (r.includes('.test.ts') ? `- \`${r}\`` : `- ${r}`)).join('\n')}\n\n${f.private ? `${note}\n\n` : ''}${cmdline}`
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
      ...(f.private
        ? ['**Security:** this repo is public. No details in commit messages, docs or issues before the fix is released.', '']
        : []),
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
      ...(f.acceptance ?? [f.expected.slice(0, 380)]).flatMap((a) => ['--acc', a]),
      '--acc',
      'The repro named in the description passes, as a regression test next to the changed code.',
      '--json',
    ];
    if (f.private) for (const t of sources(f)) args.push('--attach', t);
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
    // Read again: another process may have filed something since the start.
    store.splice(0, store.length, ...(existsSync(STORE) ? JSON.parse(readFileSync(STORE, 'utf8')) : []));
    if (f.private) {
      const n = store.filter((x) => x.private).length + 1;
      store.push({
        slug: `security-${n}`,
        task: task.key,
        artifact: evidence,
        title: 'Security finding, details only in the task until it is fixed',
        area: 'security',
        priority: f.priority,
        repro: ['attached to the task'],
        private: true,
      });
      writeFileSync(`${DIR}/private/${f.slug}.filed`, `${task.key}\n`);
      rmSync(`${DIR}/private/${f.slug}.json`);
    } else {
      store.push({ slug: f.slug, task: task.key, artifact: evidence, ...f, private: undefined, repro: f.repro });
      rmSync(`${DIR}/candidates/${f.slug}.json`);
    }
    writeFileSync(STORE, JSON.stringify(store, null, 1) + '\n');
  });
} else {
  console.log('check|merge|hide|file <slug>...');
  process.exit(2);
}
