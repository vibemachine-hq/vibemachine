import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorLine, failedTests, flakyFailures, flakyTests, githubReport } from './e2e-select.mjs';
import {
  classify,
  failedFiles,
  FILE_FAILURE,
  flakyReports,
  leakedErrors,
  leakNote,
  loadFactor,
  overBudget,
  rerunOptions,
  slowFiles,
  slowNote,
  splitQuarantined,
} from './test-rerun.mjs';

const report = (files, success = false) => ({
  success,
  testResults: files.map(([name, status, failed = []]) => ({
    name: `/repo/${name}`,
    status,
    assertionResults: failed.map((t) => ({ status: 'failed', fullName: t })),
  })),
});

describe('vitest rerun of failed files (VM-530)', () => {
  it('lists the failed files with their failed tests', () => {
    const r = failedFiles(
      report([
        ['a.test.ts', 'passed'],
        ['b.test.ts', 'failed', ['b > x']],
      ]),
      '/repo',
    );
    expect(r).toEqual({
      files: [{ file: 'b.test.ts', tests: ['b > x'], errors: { 'b > x': '' } }],
      unattributed: false,
    });
    expect(failedFiles(null)).toBeNull();
    expect(failedFiles(report([['a.test.ts', 'passed']]), '/repo')?.unattributed).toBe(true);
  });
  it('pass on the rerun = flaky, fail again = failure', () => {
    const first = {
      files: [
        { file: 'a', tests: [] },
        { file: 'b', tests: [] },
      ],
      unattributed: false,
    };
    const r = classify(first, { files: [{ file: 'b', tests: [] }], unattributed: false });
    expect(r.flaky.map((f) => f.file)).toEqual(['a']);
    expect(r.failed.map((f) => f.file)).toEqual(['b']);
    // No usable rerun report or an error outside the files: nothing counts as flaky.
    expect(classify(first, null).flaky).toEqual([]);
    expect(classify(first, { files: [], unattributed: true }).flaky).toEqual([]);
  });
  it('reports a file whose hook or import failed once, with its error (VM-3041)', () => {
    const { files } = failedFiles(
      {
        success: false,
        testResults: [
          {
            name: '/repo/hook.test.ts',
            status: 'failed',
            message: 'Hook timed out in 10000ms.\n    at hook (hook.test.ts:3)',
            assertionResults: [
              { status: 'skipped', fullName: 'a > x', failureMessages: [] },
              { status: 'skipped', fullName: 'a > y', failureMessages: [] },
            ],
          },
          {
            name: '/repo/b.test.ts',
            status: 'failed',
            message: '',
            assertionResults: [{ status: 'failed', fullName: 'b > x', failureMessages: ['Error: no'] }],
          },
        ],
      },
      '/repo',
    );
    expect(flakyReports(files)).toEqual([
      { file: 'hook.test.ts', name: FILE_FAILURE, error: 'Hook timed out in 10000ms.' },
      { file: 'b.test.ts', name: 'b > x', error: 'Error: no' },
    ]);
    // Never tolerated: with the hook failing none of the file's tests ran.
    const q = [{ file: 'hook.test.ts', name: FILE_FAILURE }];
    expect(splitQuarantined([files[0]], q).tolerated).toEqual([]);
  });
  it('keeps the options, drops file filters and the shard', () => {
    expect(rerunOptions(['packages/master', '-t', 'flips', '--shard', '1/2', '--bail=1', '--silent'])).toEqual([
      '-t',
      'flips',
      '--bail=1',
      '--silent',
    ]);
  });
  it('orders per-file durations from the JSON report and ignores missing timings', () => {
    const r = slowFiles(
      {
        testResults: [
          { name: '/repo/slow.test.ts', startTime: 1000, endTime: 32000 },
          { name: '/repo/fast.test.ts', startTime: 1000, endTime: 4000 },
          { name: '/repo/no-time.test.ts' },
        ],
      },
      '/repo',
    );
    expect(r).toEqual([
      { file: 'slow.test.ts', seconds: 31 },
      { file: 'fast.test.ts', seconds: 3 },
    ]);
  });
  it('stretches the per-file budget by the load per CPU, 1–4 (VM-2154)', () => {
    expect(loadFactor(2, 8)).toBe(1);
    expect(loadFactor(12, 8)).toBe(1.5);
    expect(loadFactor(80, 8)).toBe(4);
    expect(loadFactor(NaN, 8)).toBe(1);
    expect(loadFactor(5, 0)).toBe(1);
  });
  it('holds known slow files to a wider budget and names the load in the note (VM-2154)', () => {
    const slow = [
      { file: 'scenarios.e2e.test.ts', seconds: 93 },
      { file: 'service.test.ts', seconds: 67 },
      { file: 'other.test.ts', seconds: 31 },
    ];
    const known = ['scenarios.e2e.test.ts'];
    expect(overBudget(slow, 1, known).map((f) => f.file)).toEqual(['service.test.ts', 'other.test.ts']);
    // The gate of VM-2154: 4 CPUs busy with e2e prep → only the file far over its budget is left.
    const over = overBudget(slow, 2, known);
    expect(over).toEqual([{ file: 'service.test.ts', seconds: 67, budget: 60 }]);
    expect(slowNote(over, 2)).toBe(
      "unit test files over budget (budgets ×2.0 for the node's load): service.test.ts (67.0s)",
    );
    expect(slowNote(overBudget(slow, 1, known), 1)).toBe(
      'unit test files over budget: service.test.ts (67.0s), other.test.ts (31.0s)',
    );
    expect(slowNote([], 1)).toBeNull();
  });
});

describe('e2e flaky tests from the Playwright JSON report', () => {
  it('lists tests whose status is flaky', () => {
    const rep = {
      suites: [
        {
          title: 'screens.spec.ts',
          specs: [
            { title: 'a', file: 'screens.spec.ts', line: 3, tests: [{ projectName: 'desktop', status: 'flaky' }] },
            { title: 'b', file: 'screens.spec.ts', line: 9, tests: [{ projectName: 'phone', status: 'expected' }] },
          ],
          suites: [
            {
              title: 'group',
              specs: [
                { title: 'c', file: 'screens.spec.ts', line: 20, tests: [{ projectName: 'phone', status: 'flaky' }] },
              ],
            },
          ],
        },
      ],
    };
    expect(flakyTests(rep)).toEqual(['[desktop] screens.spec.ts:3 › a', '[phone] screens.spec.ts:20 › group › c']);
    expect(flakyTests(undefined)).toEqual([]);
  });

  it('flaky tests carry the error of their failed attempt, colours stripped (VM-1202)', () => {
    const failed = {
      status: 'timedOut',
      error: {
        message: '\u001b[31mError: expect(locator).toBeVisible() failed\u001b[39m\n\nLocator: getByRole(...)',
        location: { file: '/repo/e2e/setup.spec.ts', line: 112, column: 3 },
      },
    };
    const rep = {
      suites: [
        {
          title: 'setup.spec.ts',
          specs: [
            {
              title: 'wizard',
              file: 'setup.spec.ts',
              line: 48,
              tests: [{ projectName: 'phone', status: 'flaky', results: [failed, { status: 'passed' }] }],
            },
          ],
        },
      ],
    };
    expect(flakyFailures(rep)).toEqual([
      {
        test: '[phone] setup.spec.ts:48 › wizard',
        name: 'wizard',
        file: 'setup.spec.ts',
        line: 48,
        status: 'timedOut',
        error: 'Error: expect(locator).toBeVisible() failed (at e2e/setup.spec.ts:112)',
      },
    ]);
    expect(errorLine(undefined)).toBe('no error recorded');
    expect(errorLine({ value: 'boom' })).toBe('boom');
  });

  it('failed tests carry the error of their last attempt; GitHub gets annotations and a summary (VM-1466)', () => {
    const attempt = (message) => ({ status: 'failed', error: { message } });
    const rep = {
      suites: [
        {
          title: 'inbox.spec.ts',
          specs: [
            {
              title: 'filters, 100%',
              file: 'inbox.spec.ts',
              line: 7,
              tests: [
                { projectName: 'desktop', status: 'unexpected', results: [attempt('first'), attempt('second\nmore')] },
                { projectName: 'phone', status: 'expected', results: [{ status: 'passed' }] },
                { projectName: 'phone', status: 'flaky', results: [attempt('a|b'), { status: 'passed' }] },
              ],
            },
          ],
        },
      ],
    };
    const failed = failedTests(rep);
    expect(failed).toEqual([
      {
        test: '[desktop] inbox.spec.ts:7 › filters, 100%',
        name: 'filters, 100%',
        file: 'inbox.spec.ts',
        line: 7,
        status: 'failed',
        error: 'second',
      },
    ]);
    const gh = githubReport({ failed, flaky: flakyFailures(rep), outside: ['worker crashed'] });
    expect(gh.annotations).toEqual([
      '::error file=e2e/inbox.spec.ts,line=7,title=e2e failed%3A [desktop] inbox.spec.ts%3A7 › filters%2C 100%25::second',
      '::error title=e2e error outside any test::worker crashed',
      '::warning file=e2e/inbox.spec.ts,line=7,title=e2e flaky%3A [phone] inbox.spec.ts%3A7 › filters%2C 100%25::a|b',
    ]);
    expect(gh.summary).toContain('### Failed (1)');
    expect(gh.summary).toContain('| [desktop] inbox.spec.ts:7 › filters, 100% | second |');
    expect(gh.summary).toContain('| [phone] inbox.spec.ts:7 › filters, 100% | a\\|b |');
    expect(githubReport({ failed: [], flaky: [], outside: [] }).summary).toContain('All e2e tests passed.');
  });
});

describe('quarantined tests in the vitest rerun (VM-1670)', () => {
  const q = [
    { file: 'packages/a.test.ts', name: 'a > flips' },
    { file: './packages/whole.test.ts', name: '*' },
  ];
  it('tolerates a file only when every test that failed twice is quarantined', () => {
    const { tolerated, failed } = splitQuarantined(
      [
        { file: 'packages/a.test.ts', tests: ['a > flips'] },
        { file: 'packages/b.test.ts', tests: ['b > x'] },
        { file: 'packages/a2.test.ts', tests: [] },
        { file: 'packages/whole.test.ts', tests: ['any > test'] },
      ],
      q,
    );
    expect(tolerated.map((f) => f.file)).toEqual(['packages/a.test.ts', 'packages/whole.test.ts']);
    expect(failed.map((f) => f.file)).toEqual(['packages/b.test.ts', 'packages/a2.test.ts']);
    const mixed = splitQuarantined([{ file: 'packages/a.test.ts', tests: ['a > flips', 'a > real'] }], q);
    expect(mixed.tolerated).toEqual([]);
  });
  it('keeps the first failure message per test without stack frames', () => {
    const r = failedFiles(
      {
        success: false,
        testResults: [
          {
            name: '/repo/c.test.ts',
            status: 'failed',
            assertionResults: [
              {
                status: 'failed',
                fullName: 'c > y',
                failureMessages: ['AssertionError: 1 !== 2\n    at foo (c.ts:1)'],
              },
            ],
          },
        ],
      },
      '/repo',
    );
    expect(r.files[0].errors).toEqual({ 'c > y': 'AssertionError: 1 !== 2' });
  });
});

describe('unhandled errors of the first run (VM-2982)', () => {
  const err = (file, message = 'The database connection is not open\n    at x (y.ts:1)') => ({
    file,
    name: 'TypeError',
    message,
  });
  it('count unless they came up in a file whose rerun decides', () => {
    const errors = [err('/repo/a.test.ts'), err('/repo/b.test.ts'), err(null)];
    const leaked = leakedErrors(errors, ['a.test.ts'], '/repo');
    expect(leaked.map((e) => e.file)).toEqual(['b.test.ts', null]);
    expect(leakNote(leaked)).toBe(
      '2 unhandled errors: TypeError: The database connection is not open (while b.test.ts ran)',
    );
    expect(leakNote([leaked[1]])).toBe('1 unhandled error: TypeError: The database connection is not open');
    expect(leakedErrors(undefined, [])).toEqual([]);
  });

  // The real script on two files: `a` fails only the first time, `b` passes and leaks a rejection the first time.
  it('fail the step although the failed file passed its rerun, and stay flaky without one', { timeout: 60_000 }, () => {
    const root = resolve(import.meta.dirname, '..');
    mkdirSync(join(root, 'node_modules/.tmp'), { recursive: true });
    const dir = mkdtempSync(join(root, 'node_modules/.tmp/rerun-'));
    const once = (name) => `const first = !existsSync(${JSON.stringify(join(dir, name))});
      writeFileSync(${JSON.stringify(join(dir, name))}, '');`;
    const head = `import { existsSync, writeFileSync } from 'node:fs';\nimport { expect, it } from 'vitest';\n`;
    const run = () => {
      for (const f of ['a.ran', 'b.ran', 'note']) rmSync(join(dir, f), { force: true });
      const r = spawnSync(process.execPath, [join(root, 'scripts/test-rerun.mjs')], {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          VIBEM_GATE_NOTE_FILE: join(dir, 'note'),
          VIBEM_FLAKY_REGISTRY: '0',
          VIBEM_TEST_RERUN: '1',
        },
      });
      return { status: r.status, out: r.stdout + r.stderr, note: readFileSync(join(dir, 'note'), 'utf8') };
    };
    try {
      writeFileSync(join(dir, 'vitest.config.mjs'), 'export default { test: { include: ["*.test.mjs"] } };');
      writeFileSync(join(dir, 'a.test.mjs'), `${head}it('a', () => { ${once('a.ran')} expect(first).toBe(false); });`);
      const leak = `if (first) void Promise.reject(new Error('leaked')); await new Promise((r) => setTimeout(r, 20));`;
      writeFileSync(join(dir, 'b.test.mjs'), `${head}it('b', async () => { ${once('b.ran')} ${leak} });`);
      const leaky = run();
      expect(leaky.status, leaky.out).toBe(1);
      expect(leaky.note.split('\n')[0]).toBe('1 unhandled error: Error: leaked (while b.test.mjs ran)');
      expect(leaky.note).toContain('flaky (passed on rerun): a.test.mjs');
      writeFileSync(join(dir, 'b.test.mjs'), `${head}it('b', () => { ${once('b.ran')} });`);
      const clean = run();
      expect(clean.status, clean.out).toBe(0);
      expect(clean.note).not.toContain('unhandled');
      // A file that failed twice comes before the flaky one: the gate summary shows the first note only (VM-3022).
      writeFileSync(join(dir, 'b.test.mjs'), `${head}it('b', () => { expect(1).toBe(2); });`);
      const failing = run();
      expect(failing.status, failing.out).toBe(1);
      expect(failing.note.split('\n').slice(0, 2)).toEqual([
        'failed twice: b.test.mjs',
        'flaky (passed on rerun): a.test.mjs',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
