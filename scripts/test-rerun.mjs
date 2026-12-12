// `pnpm test` (task VM-530): the unit suite runs once; only the files that failed run again, once. A file that passes
// on the rerun is flaky — listed at the end and in the gate summary (VIBEM_GATE_NOTE_FILE), never silently ignored; a
// file that fails again is a real failure (exit 1). Workers: VIBEM_TEST_WORKERS (scripts/test-workers.mjs).
// Arguments go to `vitest run` unchanged (`pnpm test packages/master`). VIBEM_TEST_RERUN=0 = plain vitest, no rerun.
// Flaky-test registry (VM-1670): flaky tests are reported with `vibem test flaky` inside runs; a file whose tests that
// failed twice are all quarantined by the owner is reported as `quarantined: failed` and does not fail the run.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isQuarantined, quarantinedTests, reportFlaky } from './flaky-registry.mjs';
import { testWorkers } from './test-workers.mjs';

const root = resolve(import.meta.dirname, '..');

/**
 * Failed files and their failed tests from a vitest JSON report.
 * @returns {{ files: { file: string, tests: string[] }[], unattributed: boolean } | null} null = no usable report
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

/**
 * Failed files whose failed tests are all quarantined (VM-1670) vs the rest. A file that failed without a failed test
 * (a crash, a hook) is never tolerated.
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

function reportSlowFiles(report, cwd = root) {
  const slow = slowFiles(report, cwd);
  if (!slow.length) return;
  console.log('\ntest: 10 slowest files (per-file test time; imports excluded):');
  for (const { file, seconds } of slow.slice(0, 10)) console.log(`  ${seconds.toFixed(1)}s  ${file}`);
  const overBudget = slow.filter((f) => f.seconds > 30);
  if (overBudget.length) {
    const names = overBudget.map((f) => `${f.file} (${f.seconds.toFixed(1)}s)`);
    note(`unit test files over 30 s: ${names.join(', ')}`);
  }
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

function vitest(args, json) {
  const bin = join(root, 'node_modules/.bin/vitest');
  const r = spawnSync(bin, ['run', ...args, '--reporter=default', '--reporter=json', `--outputFile.json=${json}`], {
    stdio: 'inherit',
    cwd: process.cwd(),
  });
  let report = null;
  try {
    report = JSON.parse(readFileSync(json, 'utf8'));
  } catch {
    // no report (crash before the reporter ran)
  }
  return { status: r.status ?? 1, report };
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
  try {
    const run1 = vitest(args, join(tmp, 'run1.json'));
    reportSlowFiles(run1.report, process.cwd());
    if (run1.status === 0) return 0;
    const first = failedFiles(run1.report, process.cwd());
    if (!first || first.unattributed || !first.files.length) {
      console.log('test: the run failed outside any test file; no rerun');
      note('failed outside any test file');
      return run1.status;
    }
    const names = first.files.map((f) => f.file);
    console.log(`\ntest: rerunning ${names.length} failed file(s) once: ${names.join(' ')}`);
    const opts = rerunOptions(args);
    const run2 = vitest([...opts, ...names], join(tmp, 'run2.json'));
    const second = run2.status === 0 ? { files: [], unattributed: false } : failedFiles(run2.report, process.cwd());
    const { flaky, failed: twice } = classify(first, second);
    if (flaky.length) {
      console.log(`\ntest: FLAKY — failed, then passed on the rerun (file or update a flaky-test task):`);
      for (const f of flaky) console.log(`  ${f.file}${f.tests.length ? `: ${f.tests.join(' | ')}` : ''}`);
      note(`flaky (passed on rerun): ${flaky.map((f) => f.file).join(', ')}`);
      const reported = reportFlaky(
        flaky.flatMap((f) => f.tests.map((name) => ({ file: f.file, name, error: f.errors?.[name] }))),
      );
      for (const l of reported) console.log(`  registry: ${l}`);
    }
    // The rerun's failed tests decide the quarantine (the first run may have failed more of the file).
    const rerunOf = new Map((second?.files ?? []).map((f) => [f.file, f]));
    const quarantine = twice.length ? quarantinedTests() : [];
    const { tolerated, failed } = splitQuarantined(
      twice.map((f) => rerunOf.get(f.file) ?? { ...f, tests: [] }),
      quarantine,
    );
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
      note(`failed twice: ${failed.map((f) => f.file).join(', ')}`);
      return 1;
    }
    return 0;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
