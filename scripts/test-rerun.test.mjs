import { describe, expect, it } from 'vitest';
import { flakyTests } from './e2e-select.mjs';
import { classify, failedFiles, rerunOptions } from './test-rerun.mjs';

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
    expect(r).toEqual({ files: [{ file: 'b.test.ts', tests: ['b > x'] }], unattributed: false });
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
  it('keeps the options, drops file filters and the shard', () => {
    expect(rerunOptions(['packages/master', '-t', 'flips', '--shard', '1/2', '--bail=1', '--silent'])).toEqual([
      '-t',
      'flips',
      '--bail=1',
      '--silent',
    ]);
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
});
