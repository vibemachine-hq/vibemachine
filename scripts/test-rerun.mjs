// `pnpm test` (task VM-530): the unit suite runs once; only the files that failed run again, once. A file that passes
// on the rerun is flaky — listed at the end and in the gate summary (VIBEM_GATE_NOTE_FILE), never silently ignored; a
// file that fails again is a real failure (exit 1). Workers: VIBEM_TEST_WORKERS (scripts/test-workers.mjs).
// Arguments go to `vitest run` unchanged (`pnpm test packages/master`). VIBEM_TEST_RERUN=0 = plain vitest, no rerun.
// Unhandled errors (VM-2982): vitest fails a run for them, and so does this script, also when every failed file passed on
// the rerun — unless the error came up in one of those files, whose rerun was clean.
// Flaky-test registry (VM-1670): flaky tests are reported with `vibem test flaky` inside runs; a file whose tests that
// failed twice are all quarantined by the owner is reported as `quarantined: failed` and does not fail the run.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_SLOW } from './known-slow.mjs';
import { isQuarantined, quarantinedTests, reportFlaky } from './flaky-registry.mjs';
import { testWorkers } from './test-workers.mjs';

const root = resolve(import.meta.dirname, '..');

/**
 * Failed files and their failed tests from a vitest JSON report.
 * @returns {{ files: { file: string, tests: string[], message?: string }[], unattributed: boolean } | null} null = no
 * usable report
 */
export function failedFiles(report, cwd = root) {
  if (!report || !Array.isArray(report.testResults)) return null;
  const files = report.testResults
    .filter((r) => r.status === 'failed')
    .map((r) => {
      const failed = (r.assertionResults ?? []).filter((a) => a.status === 'failed');
      return {
        file: relative(cwd, r.name),
        tests: failed.map((a) => a.fullName ?? a.title),
        // The first failure message per test (VM-1670: the registry's error).
        errors: Object.fromEntries(failed.map((a) => [a.fullName ?? a.title, firstLine(a.failureMessages?.[0])])),
        // Without a failed test the file's hooks or its import failed: vitest puts the error on the file.
        ...(failed.length ? {} : { message: firstLine(r.message) }),
      };
    });
  // A failed run with no failed file (unhandled error, config error): nothing narrower to rerun.
  return { files, unattributed: report.success === false && files.length === 0 };
}

/** The first lines of a failure message (stack frames dropped). */
const firstLine = (message) =>
  String(message ?? '')
    .split('\n')
    .filter((l) => !/^\s+at /.test(l))
    .slice(0, 6)
    .join('\n')
    .trim();

/** The registry's test name for a file that failed without a failed test (VM-3041). */
export const FILE_FAILURE = '(file hooks or import)';

/** What the registry is told of flaky files: each failed test, or the file itself when none of its tests failed. */
export function flakyReports(flaky) {
  return flaky.flatMap((f) =>
    f.tests.length
      ? f.tests.map((name) => ({ file: f.file, name, error: f.errors?.[name] }))
      : [{ file: f.file, name: FILE_FAILURE, error: f.message }],
  );
}

/**
 * Failed files whose failed tests are all quarantined (VM-1670) vs the rest. A file that failed without a failed test
 * (a crash, a hook) is never tolerated, also not by a quarantine of `FILE_FAILURE`: none of its tests may have run.
 */
export function splitQuarantined(failed, quarantined) {
  const tolerated = failed.filter(
    (f) => f.tests.length > 0 && f.tests.every((t) => isQuarantined(quarantined, f.file, t)),
  );
  return { tolerated, failed: failed.filter((f) => !tolerated.includes(f)) };
}

/** Slowest test files by Vitest's per-file execution time (imports are excluded). */
export function slowFiles(report, cwd = root) {
  if (!report || !Array.isArray(report.testResults)) return [];
  return report.testResults
    .map((r) => {
      const start = typeof r.startTime === 'number' ? r.startTime : Date.parse(r.startTime);
      const end = typeof r.endTime === 'number' ? r.endTime : Date.parse(r.endTime);
      return { file: relative(cwd, r.name), seconds: (end - start) / 1000 };
    })
    .filter((r) => Number.isFinite(r.seconds) && r.seconds >= 0)
    .sort((a, b) => b.seconds - a.seconds);
}

/** Budget of one unit test file on an idle node (AGENTS.md: over 20 s alone is a finding; the report allows 30 s). */
export const SLOW_FILE_S = 30;
/** Budget of a file in KNOWN_SLOW (scripts/known-slow.mjs): the scenario suites take ~1 min alone by design. */
export const KNOWN_SLOW_FILE_S = 120;
/** The budget stretches with the node's load (load average per CPU), at most this much (VM-2154). */
export const MAX_LOAD_FACTOR = 4;

/**
 * How much a busy node stretches the per-file budget (VM-2154): the 1-minute load average per CPU, 1–4. Per-file
 * times are wall clock: the gate runs the suite with a worker per CPU next to the e2e build, and a node with other
 * runs triples them (scheduler/service.test: ~28 s alone, 67 s in such a gate).
 */
export function loadFactor(load1, cpus) {
  if (!(cpus > 0) || !Number.isFinite(load1)) return 1;
  return Math.min(MAX_LOAD_FACTOR, Math.max(1, load1 / cpus));
}

/**
 * Files over their budget: {@link SLOW_FILE_S}, {@link KNOWN_SLOW_FILE_S} for the known slow ones, both stretched by
 * `factor` ({@link loadFactor}).
 */
export function overBudget(slow, factor = 1, known = KNOWN_SLOW) {
  return slow
    .map((f) => ({ ...f, budget: (known.includes(f.file) ? KNOWN_SLOW_FILE_S : SLOW_FILE_S) * factor }))
    .filter((f) => f.seconds > f.budget);
}

/** The summary note on files over budget, or null. */
export function slowNote(over, factor) {
  if (!over.length) return null;
  const names = over.map((f) => `${f.file} (${f.seconds.toFixed(1)}s)`);
  const busy = factor > 1 ? ` (budgets ×${factor.toFixed(1)} for the node's load)` : '';
  return `unit test files over budget${busy}: ${names.join(', ')}`;
}

/** Prints the slowest files; returns the note for the files over budget (null = none). */
function reportSlowFiles(report, cwd, factor) {
  const slow = slowFiles(report, cwd);
  if (!slow.length) return null;
  console.log('\ntest: 10 slowest files (per-file test time; imports excluded):');
  for (const { file, seconds } of slow.slice(0, 10)) console.log(`  ${seconds.toFixed(1)}s  ${file}`);
  const over = overBudget(slow, factor);
  if (over.length) {
    console.log(
      `test: over budget (${SLOW_FILE_S} s, known slow files ${KNOWN_SLOW_FILE_S} s; ×${factor.toFixed(1)} for the load):`,
    );
    for (const f of over) console.log(`  ${f.seconds.toFixed(1)}s > ${f.budget.toFixed(0)}s  ${f.file}`);
  }
  return slowNote(over, factor);
}

// vitest options that take the next argument as their value (anything else not starting with `-` is a file filter).
const VALUE_OPTS = new Set([
  '-t',
  '--testNamePattern',
  '-c',
  '--config',
  '-r',
  '--root',
  '--dir',
  '--project',
  '--pool',
  '--environment',
  '--exclude',
  '--retry',
  '--bail',
  '--reporter',
  '--outputFile',
  '--maxWorkers',
  '--shard',
  '--sequence.seed',
  '--testTimeout',
  '--hookTimeout',
  '--mode',
]);

/** The first run's options without its file filters and its shard (the rerun names the failed files itself). */
export function rerunOptions(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) continue;
    const takesValue = VALUE_OPTS.has(a) && i + 1 < args.length;
    if (a === '--shard' || a.startsWith('--shard=')) {
      if (takesValue) i++;
      continue;
    }
    out.push(a);
    if (takesValue) out.push(args[++i]);
  }
  return out;
}

/** Splits the first run's failures by the rerun's outcome. */
export function classify(first, rerun) {
  const still = new Set(rerun?.files.map((f) => f.file) ?? first.files.map((f) => f.file));
  if (rerun?.unattributed) for (const f of first.files) still.add(f.file);
  return {
    flaky: first.files.filter((f) => !still.has(f.file)),
    failed: first.files.filter((f) => still.has(f.file)),
  };
}

/**
 * The unhandled errors of the first run that its rerun says nothing about (VM-2982): those that came up in a file that
 * did not run again. `errors` = the output of scripts/vitest-errors-reporter.mjs.
 */
export function leakedErrors(errors, rerunFiles, cwd = root) {
  return (errors ?? [])
    .map((e) => ({ file: e.file ? relative(cwd, e.file) : null, error: `${e.name}: ${firstLine(e.message)}` }))
    .filter((e) => !e.file || !rerunFiles.includes(e.file));
}

/** The summary note on unhandled errors: how many, and the first one with the file that ran at the time. */
export function leakNote(leaked) {
  const { file, error } = leaked[0];
  const n = leaked.length;
  return `${n} unhandled error${n === 1 ? '' : 's'}: ${error.split('\n')[0]}${file ? ` (while ${file} ran)` : ''}`;
}

function vitest(args, json) {
  const bin = join(root, 'node_modules/.bin/vitest');
  const reporters = ['default', 'json', join(root, 'scripts/vitest-errors-reporter.mjs')];
  const errorsFile = `${json}.errors`;
  const r = spawnSync(bin, ['run', ...args, ...reporters.map((x) => `--reporter=${x}`), `--outputFile.json=${json}`], {
    stdio: 'inherit',
    cwd: process.cwd(),
    env: { ...process.env, VIBEM_TEST_ERRORS_FILE: errorsFile },
  });
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null; // no report (crash before the reporter ran)
    }
  };
  return { status: r.status ?? 1, report: read(json), errors: read(errorsFile) ?? [] };
}

const note = (line) =>
  process.env.VIBEM_GATE_NOTE_FILE && appendFileSync(process.env.VIBEM_GATE_NOTE_FILE, `${line}\n`);

function main(args) {
  if (process.env.VIBEM_TEST_RERUN === '0') {
    const r = spawnSync(join(root, 'node_modules/.bin/vitest'), ['run', ...args], { stdio: 'inherit' });
    return r.status ?? 1;
  }
  const { workers, source } = testWorkers();
  console.log(`test: ${workers} vitest worker(s) (${source})`);
  const tmp = mkdtempSync(join(tmpdir(), 'vibem-test-rerun-'));
  // The gate summary shows the step's first note: failures go first, the slow files last (VM-2154).
  let slow = null;
  const loadAtStart = loadavg()[0];
  try {
    const run1 = vitest(args, join(tmp, 'run1.json'));
    const factor = loadFactor(Math.max(loadAtStart, loadavg()[0]), availableParallelism());
    slow = reportSlowFiles(run1.report, process.cwd(), factor);
    if (run1.status === 0) return 0;
    const first = failedFiles(run1.report, process.cwd());
    if (!first || first.unattributed || !first.files.length) {
      console.log('test: the run failed outside any test file; no rerun');
      const all = leakedErrors(run1.errors, [], process.cwd());
      note(all.length ? leakNote(all) : 'failed outside any test file');
      return run1.status;
    }
    const names = first.files.map((f) => f.file);
    console.log(`\ntest: rerunning ${names.length} failed file(s) once: ${names.join(' ')}`);
    const opts = rerunOptions(args);
    const run2 = vitest([...opts, ...names], join(tmp, 'run2.json'));
    const second = run2.status === 0 ? { files: [], unattributed: false } : failedFiles(run2.report, process.cwd());
    const { flaky, failed: twice } = classify(first, second);
    const leaked = leakedErrors(run1.errors, names, process.cwd());
    // The rerun's failed tests decide the quarantine (the first run may have failed more of the file).
    const rerunOf = new Map((second?.files ?? []).map((f) => [f.file, f]));
    const quarantine = twice.length ? quarantinedTests() : [];
    const { tolerated, failed } = splitQuarantined(
      twice.map((f) => rerunOf.get(f.file) ?? { ...f, tests: [] }),
      quarantine,
    );
    // First: the gate summary shows only the first note, so what fails the step goes before what does not (VM-3022).
    if (leaked.length) note(leakNote(leaked));
    if (failed.length) note(`failed twice: ${failed.map((f) => f.file).join(', ')}`);
    if (flaky.length) {
      console.log(`\ntest: FLAKY — failed, then passed on the rerun (file or update a flaky-test task):`);
      for (const f of flaky) console.log(`  ${f.file}${f.tests.length ? `: ${f.tests.join(' | ')}` : ''}`);
      note(`flaky (passed on rerun): ${flaky.map((f) => f.file).join(', ')}`);
      const reported = reportFlaky(flakyReports(flaky));
      for (const l of reported) console.log(`  registry: ${l}`);
    }
    if (tolerated.length) {
      console.log(`\ntest: quarantined: failed (the owner quarantined these tests; not counted):`);
      for (const f of tolerated) console.log(`  ${f.file}: ${f.tests.join(' | ')}`);
      note(
        `quarantined: failed (not counted): ${tolerated.map((f) => `${f.file}: ${f.tests.join(' | ')}`).join('; ')}`,
      );
    }
    if (failed.length) {
      console.log(`\ntest: FAILED again on the rerun:`);
      for (const f of failed) console.log(`  ${f.file}`);
    }
    if (leaked.length) {
      console.log(
        `\ntest: UNHANDLED ERRORS in the first run (a rerun does not clear them; often a timer or promise that`,
      );
      console.log(`  outlived its test, in this or an earlier file of the worker):`);
      for (const e of leaked) console.log(`  ${e.file ? `while ${e.file} ran: ` : ''}${e.error.split('\n')[0]}`);
    }
    return failed.length || leaked.length ? 1 : 0;
  } finally {
    if (slow) note(slow);
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
