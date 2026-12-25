// CI job logs for agents (task VM-1382): tails without timestamps and colours, highlights, run and job selection.
import { describe, expect, it } from 'vitest';
import { actionsJobOf, logAtError, logHighlights, logTail, readCiLogs } from './ci-logs.js';
import { FakeGitProvider } from './fake.js';
import type { CiJobInfo, CiRunInfo } from './provider.js';

const at = (s: string) => `2026-12-10T06:2${s}.1234567Z `;
/** A Nightly gate log as GitHub stores it: timestamps, colours, groups, Playwright's and the gate's summaries. */
const LOG = [
  `${at('0:00')}##[group]Run scripts/gate.sh`,
  `${at('0:00')}gate: CI mode (e2e all, perf off)`,
  `${at('0:01')}##[endgroup]`,
  `${at('0:02')} \u001b[31mFAIL\u001b[39m  packages/web/src/x.test.ts > renders`,
  `${at('1:00')}  2 failed`,
  `${at('1:00')}    [desktop] › e2e/screens-chat.spec.ts:24:1 › chat: controller chat @smoke @both `,
  `${at('1:00')}    [desktop] › e2e/screens-shell.spec.ts:1510:1 › shell: sortable tables and lists `,
  `${at('1:00')}  2 flaky`,
  `${at('1:00')}    [phone] › e2e/screens-inbox.spec.ts:26:1 › inbox: flow `,
  `${at('1:00')}  74 passed (28.6m)`,
  `${at('1:01')}e2e-select: FLAKY — failed, then passed on the retry (file or update a flaky-test task with these errors):`,
  `${at('1:01')}  [phone] screens-inbox.spec.ts:26 › inbox: flow`,
  `${at('1:01')}    first attempt failed: Error: expect(locator).toBeVisible() failed`,
  `${at('1:02')}##[error]gate: e2e failed`,
  `${at('1:03')}━━ gate summary`,
  `${at('1:03')}  ok    lint (40s)`,
  `${at('1:03')}  FAIL  e2e (1718s)`,
  `${at('1:03')}gate: FAILED`,
  `${at('1:03')}##[error]Process completed with exit code 1.`,
  '',
].join('\r\n');

describe('CI log tails and highlights (VM-1382)', () => {
  it('logTail drops timestamps, colours, CRs and endgroup markers and keeps the last n lines', () => {
    const t = logTail(LOG, 3);
    expect(t.lines).toBe(18);
    expect(t.tail).toBe('  FAIL  e2e (1718s)\ngate: FAILED\n##[error]Process completed with exit code 1.');
    expect(logTail(LOG, 100).tail).toContain(' FAIL  packages/web/src/x.test.ts > renders');
    expect(logTail(LOG, 0).tail.split('\n')).toHaveLength(1);
  });

  it('logHighlights keeps the failed and flaky tests, the e2e-select details, errors and the gate summary', () => {
    expect(logHighlights(LOG)).toEqual([
      ' FAIL  packages/web/src/x.test.ts > renders',
      '  2 failed',
      '    [desktop] › e2e/screens-chat.spec.ts:24:1 › chat: controller chat @smoke @both ',
      '    [desktop] › e2e/screens-shell.spec.ts:1510:1 › shell: sortable tables and lists ',
      '  2 flaky',
      '    [phone] › e2e/screens-inbox.spec.ts:26:1 › inbox: flow ',
      '  74 passed (28.6m)',
      'e2e-select: FLAKY — failed, then passed on the retry (file or update a flaky-test task with these errors):',
      '  [phone] screens-inbox.spec.ts:26 › inbox: flow',
      '    first attempt failed: Error: expect(locator).toBeVisible() failed',
      '##[error]gate: e2e failed',
      '━━ gate summary',
      '  ok    lint (40s)',
      '  FAIL  e2e (1718s)',
      'gate: FAILED',
      '##[error]Process completed with exit code 1.',
    ]);
    expect(logHighlights('nothing here\n')).toEqual([]);
  });

  it('actionsJobOf reads the run and job of a check URL', () => {
    expect(actionsJobOf('https://github.com/o/r/actions/runs/48481306909/job/148929451151')).toEqual({
      run: '48481306909',
      job: '148929451151',
    });
    expect(actionsJobOf('https://ci.example.com/build/1')).toBeNull();
    expect(actionsJobOf(null)).toBeNull();
  });
});

describe('logAtError (VM-2838)', () => {
  const ok = (n: number) => Array.from({ length: n }, (_, i) => `ok ${i}`);
  const at = (lines: string[], n = 100) => logAtError(lines.join('\n'), n);

  it('gives the last lines when they hold the first error, else the lines from a little before it', () => {
    expect(at([...ok(200), 'Error: boom', ...ok(20)])).toMatchObject({ lines: 221, from: 122, error_line: 201 });
    const early = at([...ok(200), ' FAIL  a.test.ts', ...ok(500)]);
    expect(early).toMatchObject({ lines: 701, from: 151, error_line: 201 });
    expect(early.tail.split('\n')).toHaveLength(100);
    expect(at(ok(300))).toMatchObject({ from: 201, error_line: null });
    expect(at([])).toEqual({ lines: 0, tail: '', from: 1, error_line: null });
  });

  it('a marked failure goes before a line that only looks like one, and both before the exit code', () => {
    const exit = '##[error]Process completed with exit code 1.';
    expect(at(['Error: expected by a passing test', 'src/a.ts(1,2): error TS2322: no', exit]).error_line).toBe(2);
    expect(at(['fine', 'npm error code 1', exit]).error_line).toBe(2);
    expect(at(['fine', exit]).error_line).toBe(2);
  });

  it('keeps the error within the character cap, whatever surrounds it', () => {
    const long = 'x'.repeat(9_000);
    const r = at(
      [...Array.from({ length: 60 }, () => long), ' FAIL  a', ...Array.from({ length: 60 }, () => long)],
      2000,
    );
    expect(r.tail.length).toBeLessThanOrEqual(96 * 1024);
    expect(r.tail.split('\n')[r.error_line! - r.from]).toBe(' FAIL  a');
  });
});

describe('readCiLogs (VM-1382)', () => {
  const run = (id: string, extra: Partial<CiRunInfo> = {}): CiRunInfo => ({
    id,
    workflow: 'Nightly',
    path: '.github/workflows/nightly.yml',
    title: 'Nightly',
    branch: 'develop',
    sha: `sha${id}`,
    event: 'schedule',
    status: 'completed',
    conclusion: 'failure',
    url: `https://github.com/o/r/actions/runs/${id}`,
    created_at: '2026-12-10T01:00:00Z',
    started_at: null,
    updated_at: '2026-12-10T02:00:00Z',
    duration_s: 3600,
    attempt: 1,
    failed_jobs: [],
    ...extra,
  });
  const job = (id: string, name: string, conclusion: string | null): CiJobInfo => ({
    id,
    name,
    status: conclusion ? 'completed' : 'in_progress',
    conclusion,
    url: '',
    started_at: null,
    completed_at: null,
    failed_step: conclusion === 'failure' ? 'Gate (e2e all, perf off)' : null,
  });

  function fake() {
    const git = new FakeGitProvider('o');
    git.ciRunList.set('r', [
      run('3', { status: 'in_progress', conclusion: null }),
      run('2', { workflow: 'Images', path: '.github/workflows/images.yml' }),
      run('1'),
    ]);
    git.ciJobList.set('3', [job('31', 'Nightly gate', null)]);
    git.ciJobList.set('2', [job('21', 'vibemachine (amd64)', 'failure'), job('22', 'run image', 'success')]);
    git.ciJobList.set('1', [job('11', 'Untested develop?', 'success'), job('12', 'Nightly gate', 'failure')]);
    git.ciLogs.set('12', LOG);
    git.ciLogs.set('21', 'build failed\n');
    return git;
  }

  it('the newest completed run and its failed jobs, by default', async () => {
    const r = await readCiLogs(fake(), 'r', { tail: 2 });
    expect(r.run?.id).toBe('2');
    expect(r.jobs.map((j) => [j.id, j.log, j.lines, j.tail])).toEqual([['21', 'ok', 1, 'build failed']]);
  });

  it('with a job name: the newest completed run that has it; that job only', async () => {
    const git = fake();
    const r = await readCiLogs(git, 'r', { branch: 'develop', job: 'gate', tail: 1 });
    expect(r.run?.id).toBe('1');
    expect(r.jobs.map((j) => [j.name, j.failed_step, j.tail])).toEqual([
      ['Nightly gate', 'Gate (e2e all, perf off)', '##[error]Process completed with exit code 1.'],
    ]);
    expect(r.jobs[0]!.highlights).toContain('  2 failed');
    // Runs 2 and 1 were searched, run 3 (in progress) not.
    expect(git.calls.filter((c) => c.startsWith('ciJobs:'))).toEqual(['ciJobs:r:2', 'ciJobs:r:1']);
  });

  it('a run by id; a job without a log; no run at all', async () => {
    const r = await readCiLogs(fake(), 'r', { id: '3' });
    expect(r.jobs).toEqual([expect.objectContaining({ id: '31', log: 'none', tail: '', highlights: [] })]);
    expect(await readCiLogs(fake(), 'r', { id: '9' })).toEqual({ run: null, jobs: [] });
    expect(await readCiLogs(fake(), 'r', { job: 'nope' })).toEqual({ run: null, jobs: [] });
  });

  it('a job by its id, also when its name is part of another; with firstError the log around it (VM-2838)', async () => {
    const git = fake();
    git.ciJobList.set('1', [job('11', 'test', 'failure'), job('12', 'test (node 22)', 'failure')]);
    git.ciLogs.set('11', ['ok', ' FAIL  a.test.ts', ...Array.from({ length: 300 }, () => 'ok')].join('\n'));
    const read = (firstError: boolean) => readCiLogs(git, 'r', { id: '1', job: '11', tail: 100, firstError });
    expect((await read(true)).jobs).toEqual([
      expect.objectContaining({ id: '11', lines: 302, from: 1, error_line: 2, tail: expect.stringContaining('FAIL') }),
    ]);
    const plain = (await read(false)).jobs[0]!;
    expect(plain.tail).not.toContain('FAIL');
    expect(plain).not.toHaveProperty('error_line');
  });

  it('at most five jobs: the failed one before the cancelled ones of its matrix, and how many are left out (VM-2406)', async () => {
    const git = fake();
    const matrix = (n: number) =>
      Array.from({ length: n }, (_, i) => job(`${i + 1}`, `test (${i + 1})`, i === n - 1 ? 'failure' : 'cancelled'));
    git.ciJobList.set('1', matrix(8));
    for (const opts of [{ id: '1' }, { id: '1', job: 'test' }]) {
      const r = await readCiLogs(git, 'r', opts);
      expect(r.jobs.map((j) => j.id)).toEqual(['8', '1', '2', '3', '4']);
      expect(r.omitted).toBe(3);
    }
    git.ciJobList.set('1', matrix(5));
    expect(await readCiLogs(git, 'r', { id: '1' })).not.toHaveProperty('omitted');
  });

  it('a green run lists all its jobs', async () => {
    const git = fake();
    git.ciRunList.set('r', [run('1', { conclusion: 'success' })]);
    git.ciJobList.set('1', [job('11', 'a', 'success'), job('12', 'b', 'success')]);
    const r = await readCiLogs(git, 'r', {});
    expect(r.jobs.map((j) => j.id)).toEqual(['11', '12']);
  });
});
