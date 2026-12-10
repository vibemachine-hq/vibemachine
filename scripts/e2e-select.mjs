// Selects the UI e2e tests a change affects (task VM-212, DECISIONS 2026-11-30).
// `node scripts/e2e-select.mjs`        prints the selection as JSON
// `node scripts/e2e-select.mjs --run`  prints it, then runs `pnpm e2e` with it (used by scripts/gate.sh)
// Changed files = diff against the merge base (origin/$VIBEM_MERGE_TO, else origin/main, else main) + uncommitted.
// VIBEM_GATE_E2E=all forces the full suite. Unsure -> full suite; never a silent skip.
// Workers: VIBEM_TEST_WORKERS (e2e/playwright.config.ts). A failed test is retried once (task VM-530): passed on the
// retry = flaky, listed in the output and the gate summary; failed again = the step fails.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_FILE = /\.test\.(ts|tsx|mjs)$/;
const FULL_INFRA = [
  'e2e/fixtures.ts',
  'e2e/helpers.ts',
  'e2e/playwright.config.ts',
  'scripts/test-workers.mjs',
  'e2e/tsconfig.json',
  'scripts/seed-ui.mjs',
  'scripts/gate.sh',
  'scripts/e2e-select.mjs',
  'e2e/affected.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'packages/web/package.json',
  'packages/web/vite.config.ts',
  'packages/web/index.html',
];

const matches = (file, p) => (p.endsWith('/') ? file.startsWith(p) : file === p);

/** @returns {{mode:'none'|'full'|'subset', reason:string, grep?:string, specs?:string[]}} */
export function selectE2e(changed, map, env = {}) {
  if (env.VIBEM_GATE_E2E === 'all') return { mode: 'full', reason: 'VIBEM_GATE_E2E=all' };
  // Nothing to diff = the merge target itself (pre-deploy gate on main, test runs): fail safe, full suite.
  if (!changed.filter(Boolean).length)
    return { mode: 'full', reason: 'no changes against the merge base (merge target itself)' };
  const files = changed.filter((f) => f && !TEST_FILE.test(f) && !f.endsWith('.md'));
  const greps = new Set();
  const specs = new Set();
  const why = [];
  for (const f of files) {
    if (FULL_INFRA.includes(f)) return { mode: 'full', reason: `shared infra changed: ${f}` };
    if (map.specs.includes(f)) {
      specs.add(f);
      why.push(`${f} (its own spec)`);
    } else if (f.startsWith('e2e/')) {
      return { mode: 'full', reason: `e2e file not mapped to one spec: ${f}` };
    } else if (f.startsWith('packages/web/')) {
      const hit = map.rules.filter((r) => r.paths.some((p) => matches(f, p)));
      if (!hit.length) return { mode: 'full', reason: `web file not mapped (shared UI or unknown): ${f}` };
      for (const r of hit) greps.add(r.grep);
      why.push(f);
    } else if (f.startsWith('packages/shared/') || f.startsWith('packages/agent-adapters/')) {
      return { mode: 'full', reason: `shared API types may reach the web: ${f}` };
    }
    // master / node / cli / scripts / images: no web impact
  }
  if (!greps.size && !specs.size) {
    return {
      mode: 'none',
      reason: 'no web, e2e or shared change (master/node/cli/docs only)',
    };
  }
  return {
    mode: 'subset',
    reason: `changed: ${why.join(', ')}`,
    grep: greps.size ? [...greps].join('|') : undefined,
    specs: [...specs],
  };
}

/** Flaky tests (failed, then passed on the retry) from a Playwright JSON report: `[project] file:line › title`. */
export function flakyTests(report) {
  return flakyFailures(report).map((f) => f.test);
}

// eslint-disable-next-line no-control-regex -- strips the terminal colours of Playwright's messages
const ANSI = /\u001b\[[0-9;]*m/g;

/** One line of a Playwright error: its first message line and where it was thrown. */
export function errorLine(error) {
  if (!error) return 'no error recorded';
  const first =
    String(error.message ?? error.value ?? '')
      .replace(ANSI, '')
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) ?? 'no message';
  const at = error.location ? ` (at ${error.location.file.split('/').slice(-2).join('/')}:${error.location.line})` : '';
  return `${first.slice(0, 300)}${at}`;
}

/**
 * The flaky tests of a Playwright JSON report with the error of their failed attempt (VM-1202): a flaky test passed on
 * the retry, so without it the gate summary named the test but not why it failed.
 */
export function flakyFailures(report) {
  return testsWithStatus(report, 'flaky');
}

/** The tests that failed on every attempt (`unexpected`), with the error of their last failed attempt (VM-1466). */
export function failedTests(report) {
  return testsWithStatus(report, 'unexpected');
}

function testsWithStatus(report, status) {
  const out = [];
  const walk = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        if (t.status === status) {
          const failed = (t.results ?? []).findLast((r) => r.status !== 'passed' && r.status !== 'skipped');
          out.push({
            test: `[${t.projectName}] ${spec.file}:${spec.line} › ${[...titles, spec.title].join(' › ')}`,
            file: spec.file,
            line: spec.line,
            error: errorLine(failed?.error ?? failed?.errors?.[0]),
            status: failed?.status ?? 'unknown',
          });
        }
      }
    }
    for (const child of suite.suites ?? [])
      walk(child, child.title && !child.title.endsWith('.ts') ? [...titles, child.title] : titles);
  };
  for (const suite of report?.suites ?? []) walk(suite, []);
  return out;
}

// GitHub workflow commands need %, CR and LF escaped (and in properties also : and ,).
const ghData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghProp = (s) => ghData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/**
 * GitHub Actions output for the e2e results (VM-1466): one annotation per failed (error) and flaky (warning) test and
 * a Markdown job summary. Annotations and the summary are readable without repo admin rights (the job log is not), so
 * a CI-failure task can name the failing tests. GitHub keeps at most 10 annotations of a kind per step: the summary
 * lists every test.
 */
export function githubReport({ failed, flaky, outside }) {
  const annotations = [
    ...failed.map(
      (f) =>
        `::error file=e2e/${ghProp(f.file)},line=${f.line},title=${ghProp(`e2e failed: ${f.test}`)}::${ghData(f.error)}`,
    ),
    ...outside.map((e) => `::error title=e2e error outside any test::${ghData(e)}`),
    ...flaky.map(
      (f) =>
        `::warning file=e2e/${ghProp(f.file)},line=${f.line},title=${ghProp(`e2e flaky: ${f.test}`)}::${ghData(f.error)}`,
    ),
  ];
  const md = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const section = (title, rows) =>
    rows.length ? [`### ${title} (${rows.length})`, '', '| Test | Error |', '| --- | --- |', ...rows, ''] : [];
  const summary = [
    '## e2e',
    '',
    ...(failed.length || flaky.length || outside.length ? [] : ['All e2e tests passed.', '']),
    ...section(
      'Failed',
      failed.map((f) => `| ${md(f.test)} | ${md(f.error)} |`),
    ),
    ...section(
      'Errors outside any test',
      outside.map((e) => `| — | ${md(e)} |`),
    ),
    ...section(
      'Flaky (passed on the retry)',
      flaky.map((f) => `| ${md(f.test)} | ${md(f.error)} |`),
    ),
  ].join('\n');
  return { annotations, summary };
}

const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });

function changedFiles(env) {
  const mergeTo = env.VIBEM_MERGE_TO || 'main';
  let base;
  for (const ref of [`origin/${mergeTo}`, mergeTo]) {
    const r = git('merge-base', 'HEAD', ref);
    if (r.status === 0 && r.stdout.trim()) {
      base = r.stdout.trim();
      break;
    }
  }
  if (!base) return null;
  const diff = git('diff', '--name-only', base);
  const untracked = git('ls-files', '--others', '--exclude-standard');
  if (diff.status !== 0 || untracked.status !== 0) return null;
  return [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')].filter(Boolean);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const map = JSON.parse(readFileSync(new URL('../e2e/affected.json', import.meta.url), 'utf8'));
  const changed = changedFiles(process.env);
  const sel = changed ? selectE2e(changed, map, process.env) : { mode: 'full', reason: 'merge base unknown' };
  if (!process.argv.includes('--run')) {
    console.log(`e2e-select: ${describe(sel)}`);
    console.log(JSON.stringify(sel));
    process.exit(0);
  }
  const runs = [];
  if (sel.mode === 'subset') {
    if (sel.specs.length) runs.push(sel.specs.map((s) => s.replace(/^e2e\//, '')));
    if (sel.grep) runs.push(['screens-', '--grep', sel.grep]); // every e2e/screens-<area>.spec.ts (VM-1428);
    // List what will run; a selection that matches no test falls back to the full suite (never a silent skip).
    let total = 0;
    for (const extra of runs) {
      const r = spawnSync('pnpm', ['-s', 'e2e', '--list', ...extra], { encoding: 'utf8' });
      const n = Number(/Total: (\d+) tests?/.exec(r.stdout)?.[1] ?? 0);
      if (r.status !== 0 || n === 0) {
        Object.assign(sel, { mode: 'full', reason: `selection [${extra.join(' ')}] matched no test` });
        break;
      }
      total += n;
      process.stdout.write(
        r.stdout
          .split('\n')
          .filter((l) => l.includes(' › '))
          .join('\n') + '\n',
      );
    }
    if (sel.mode === 'subset') sel.tests = total;
  }
  if (sel.mode === 'full') runs.splice(0, runs.length, []);
  const note = describe(sel);
  console.log(`e2e-select: ${note}`);
  if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${note}\n`);
  let status = 0;
  const flaky = [];
  const failed = [];
  const outside = [];
  const tmp = mkdtempSync(join(tmpdir(), 'vibem-e2e-select-'));
  for (const [i, extra] of runs.entries()) {
    const json = join(tmp, `report-${i}.json`);
    const r = spawnSync('pnpm', ['-s', 'e2e', ...extra], {
      stdio: 'inherit',
      env: { ...process.env, VIBEM_E2E_JSON: json },
    });
    if (r.status !== 0) status = r.status ?? 1;
    try {
      const report = JSON.parse(readFileSync(json, 'utf8'));
      flaky.push(...flakyFailures(report));
      failed.push(...failedTests(report));
      // Errors outside any test (a worker fixture, an unhandled rejection): Playwright only counts them at the end.
      outside.push(...(report.errors ?? []).map(errorLine));
    } catch {
      // no report (the run did not start)
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  if (flaky.length) {
    console.log(
      `e2e-select: FLAKY — failed, then passed on the retry (file or update a flaky-test task with these errors):`,
    );
    for (const f of flaky) console.log(`  ${f.test}\n    first attempt ${f.status}: ${f.error}`);
    if (process.env.VIBEM_GATE_NOTE_FILE) {
      appendFileSync(
        process.env.VIBEM_GATE_NOTE_FILE,
        `flaky (passed on retry): ${flaky.map((f) => `${f.test} — ${f.error}`).join('; ')}\n`,
      );
    }
  }
  if (outside.length) {
    console.log('e2e-select: errors outside any test (worker fixtures, unhandled rejections):');
    for (const e of outside) console.log(`  ${e}`);
    if (process.env.VIBEM_GATE_NOTE_FILE) {
      appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `e2e errors outside any test: ${outside.join('; ')}\n`);
    }
  }
  if (process.env.GITHUB_ACTIONS === 'true') {
    const gh = githubReport({ failed, flaky, outside });
    for (const a of gh.annotations) console.log(a);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${gh.summary}\n`);
  }
  process.exit(status);
}

function describe(sel) {
  if (sel.mode === 'none') return `e2e skipped: ${sel.reason}`;
  if (sel.mode === 'full') return `e2e full suite: ${sel.reason}`;
  const what = [sel.grep && `grep ${sel.grep}`, ...(sel.specs ?? [])].filter(Boolean).join('; ');
  return `e2e subset${sel.tests ? ` (${sel.tests} tests)` : ''} [${what}]: ${sel.reason}`;
}
