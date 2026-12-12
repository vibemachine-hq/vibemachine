// Selects the UI e2e tests of a gate (task VM-212, DECISIONS 2026-11-30) by tier (task VM-1437, E2E-AUDIT C2):
// - `smoke` (default): every `@smoke` test plus the tests the change affects (e2e/affected.json), each test once. When
//   the affected tests cannot be told (no diff — the merge target itself —, shared UI/infra, shared types, an unmapped
//   file), smoke only: the full suite is the GitHub Nightly gate's.
// - `all` (VIBEM_GATE_E2E=all): the full suite (the Nightly gate). `0`: none.
// `node scripts/e2e-select.mjs`        prints the selection as JSON
// `node scripts/e2e-select.mjs --run`  prints it, then runs `pnpm e2e` with it (used by scripts/gate.sh)
// Changed files = diff against the merge base (origin/$VIBEM_MERGE_TO, else origin/main, else main) + uncommitted.
// A smoke selection that lists no test falls back to the full suite; never a silent skip.
// Workers: VIBEM_TEST_WORKERS (e2e/playwright.config.ts). A failed test is retried once (task VM-530): passed on the
// retry = flaky, listed in the output and the gate summary; failed again = the step fails. Flaky-test registry
// (VM-1670): inside runs flaky tests are reported with `vibem test flaky`; when every failure is a test the owner
// quarantined, the step passes and lists them as `quarantined: failed`.
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isQuarantined, quarantinedTests, reportFlaky } from './flaky-registry.mjs';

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

/** The e2e tier of a gate (VM-1437): `smoke` unless VIBEM_GATE_E2E says `all` or `0`. */
export function e2eTier(env = {}) {
  const v = (env.VIBEM_GATE_E2E ?? '').trim();
  return v === 'all' ? 'all' : v === '0' ? 'off' : 'smoke';
}

/**
 * The gate's selection (VM-1437). `smoke`: `@smoke` plus the affected tests (`grep` over the screen sweeps, own
 * `specs`); `full`: the whole suite; `none`: skipped.
 * @returns {{mode:'none'|'full'|'smoke', tier:'all'|'off'|'smoke', reason:string, grep?:string, specs:string[]}}
 */
export function selectE2e(changed, map, env = {}) {
  const tier = e2eTier(env);
  if (tier === 'all') return { mode: 'full', tier, reason: 'VIBEM_GATE_E2E=all', specs: [] };
  if (tier === 'off') return { mode: 'none', tier, reason: 'VIBEM_GATE_E2E=0', specs: [] };
  const a = affectedE2e(changed, map);
  if (a.mode !== 'subset') {
    const later = a.mode === 'full' ? '; the full suite runs in the Nightly gate' : '';
    return { mode: 'smoke', tier, reason: `@smoke only: ${a.reason}${later}`, specs: [] };
  }
  return { mode: 'smoke', tier, reason: `@smoke + affected: ${a.reason}`, grep: a.grep, specs: a.specs };
}

/**
 * The tests a change affects (VM-212): `subset` (a grep over the screen sweeps and/or own specs), `none` (no web
 * impact) or `full` (cannot tell: shared UI or infra, shared types, an unmapped file, no diff at all).
 * @returns {{mode:'none'|'full'|'subset', reason:string, grep?:string, specs?:string[]}}
 */
export function affectedE2e(changed, map) {
  // Nothing to diff = the merge target itself (pre-deploy gate on main, test runs).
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

/** Counts and duration of Playwright JSON reports (VM-1437: the Nightly gate's job summary). */
export function runStats(reports) {
  const out = { tests: 0, passed: 0, failed: 0, flaky: 0, skipped: 0, duration_ms: 0 };
  for (const r of reports) {
    const s = r?.stats ?? {};
    out.passed += s.expected ?? 0;
    out.failed += s.unexpected ?? 0;
    out.flaky += s.flaky ?? 0;
    out.skipped += s.skipped ?? 0;
    out.duration_ms += Math.round(s.duration ?? 0);
  }
  out.tests = out.passed + out.failed + out.flaky + out.skipped;
  return out;
}

const minutes = (ms) => `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;

/** One line of run stats: `182 tests in 6 min 3 s: 180 passed, 1 flaky, 1 failed, 0 skipped`. */
export function statsLine(s) {
  return `${s.tests} tests in ${minutes(s.duration_ms)}: ${s.passed} passed, ${s.flaky} flaky, ${s.failed} failed, ${s.skipped} skipped`;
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
            // The flaky-test registry's key (VM-1670): the repo-relative file and the title path, any project.
            name: [...titles, spec.title].join(' › '),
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
export function githubReport({ failed, flaky, outside, stats, selection }) {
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
    ...(selection ? [`Tier: ${selection}`, ''] : []),
    ...(stats ? [statsLine(stats), ''] : []),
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
  const sel = selectE2e(changed ?? [], map, process.env);
  if (!changed && sel.mode === 'smoke') sel.reason = '@smoke only: merge base unknown';
  if (sel.mode === 'none') {
    console.log(`e2e-select: ${describe(sel)}`);
    process.exit(0);
  }
  if (!process.argv.includes('--run')) {
    console.log(`e2e-select: ${describe(sel)}`);
    console.log(JSON.stringify(sel));
    process.exit(0);
  }
  let runs = [];
  if (sel.mode === 'smoke') {
    // Each test once: the smoke tier, then the affected tests that are not @smoke.
    runs = smokeRuns(sel);
    // List what will run: an affected selection with nothing left is dropped; a smoke tier that lists no test falls
    // back to the full suite (never a silent skip).
    let total = 0;
    const kept = [];
    for (const [i, extra] of runs.entries()) {
      const r = spawnSync('pnpm', ['-s', 'e2e', '--list', ...extra], { encoding: 'utf8' });
      const n = Number(/Total: (\d+) tests?/.exec(r.stdout)?.[1] ?? 0);
      if (r.status !== 0 || n === 0) {
        if (i === 0) {
          Object.assign(sel, { mode: 'full', reason: `the @smoke selection matched no test` });
          break;
        }
        continue;
      }
      kept.push(extra);
      total += n;
      process.stdout.write(
        r.stdout
          .split('\n')
          .filter((l) => l.includes(' › '))
          .join('\n') + '\n',
      );
    }
    if (sel.mode === 'smoke') {
      runs = kept;
      sel.tests = total;
    }
  }
  if (sel.mode === 'full') runs = [[]];
  const note = describe(sel);
  console.log(`e2e-select: ${note}`);
  if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${note}\n`);
  let status = 0;
  const flaky = [];
  const failed = [];
  const outside = [];
  const reports = [];
  const tmp = mkdtempSync(join(tmpdir(), 'vibem-e2e-select-'));
  // The JSON reports stay next to the screenshots (the Nightly gate uploads them).
  const keep = process.env.VIBEM_E2E_REPORTS_DIR;
  for (const [i, extra] of runs.entries()) {
    const json = join(tmp, `report-${i}.json`);
    const r = spawnSync('pnpm', ['-s', 'e2e', ...extra], {
      stdio: 'inherit',
      env: { ...process.env, VIBEM_E2E_JSON: json },
    });
    if (r.status !== 0) status = r.status ?? 1;
    try {
      const report = JSON.parse(readFileSync(json, 'utf8'));
      reports.push(report);
      if (keep) {
        mkdirSync(keep, { recursive: true });
        copyFileSync(json, join(keep, `e2e-report-${i}.json`));
      }
      flaky.push(...flakyFailures(report));
      failed.push(...failedTests(report));
      // Errors outside any test (a worker fixture, an unhandled rejection): Playwright only counts them at the end.
      outside.push(...(report.errors ?? []).map(errorLine));
    } catch {
      // no report (the run did not start)
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  const stats = runStats(reports);
  if (reports.length) {
    console.log(`e2e-select: ${statsLine(stats)}`);
    if (process.env.VIBEM_GATE_NOTE_FILE) appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${statsLine(stats)}\n`);
  }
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
  if (flaky.length) {
    const reported = reportFlaky(flaky.map((f) => ({ file: `e2e/${f.file}`, name: f.name, error: f.error })));
    for (const l of reported) console.log(`  registry: ${l}`);
  }
  // Quarantined tests (VM-1670): when every failure is a test the owner quarantined (and every run left a report, no
  // error outside a test), the step passes and names them.
  const quarantine = failed.length ? quarantinedTests() : [];
  const tolerated = failed.filter((f) => isQuarantined(quarantine, `e2e/${f.file}`, f.name));
  if (tolerated.length) {
    console.log('e2e-select: quarantined: failed (the owner quarantined these tests; not counted):');
    for (const f of tolerated) console.log(`  ${f.test}\n    ${f.status}: ${f.error}`);
    if (process.env.VIBEM_GATE_NOTE_FILE) {
      appendFileSync(
        process.env.VIBEM_GATE_NOTE_FILE,
        `quarantined: failed (not counted): ${tolerated.map((f) => f.test).join('; ')}\n`,
      );
    }
    if (status !== 0 && tolerated.length === failed.length && !outside.length && reports.length === runs.length) {
      status = 0;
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
    const gh = githubReport({
      failed: failed.filter((f) => !tolerated.includes(f)),
      flaky,
      outside,
      stats: reports.length ? stats : undefined,
      selection: note,
    });
    for (const a of gh.annotations) console.log(a);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${gh.summary}\n`);
  }
  process.exit(status);
}

/** The Playwright invocations of a smoke selection: `@smoke`, then the affected tests without `@smoke` (VM-1437). */
export function smokeRuns(sel) {
  const runs = [['--grep', '@smoke']];
  if (sel.specs?.length) runs.push([...sel.specs.map((s) => s.replace(/^e2e\//, '')), '--grep-invert', '@smoke']);
  // every e2e/screens-<area>.spec.ts (VM-1428)
  if (sel.grep) runs.push(['screens-', '--grep', sel.grep, '--grep-invert', '@smoke']);
  return runs;
}

/** The gate summary line: the tier, what runs and why. */
export function describe(sel) {
  if (sel.mode === 'none') return `e2e skipped (tier off): ${sel.reason}`;
  if (sel.mode === 'full') return `e2e tier all, full suite: ${sel.reason}`;
  const what = ['@smoke', sel.grep && `grep ${sel.grep}`, ...(sel.specs ?? [])].filter(Boolean).join('; ');
  return `e2e tier smoke${sel.tests ? ` (${sel.tests} tests)` : ''} [${what}]: ${sel.reason}`;
}
