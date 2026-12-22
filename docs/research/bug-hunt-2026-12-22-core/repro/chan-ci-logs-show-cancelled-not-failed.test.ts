// VM-2222: `ci.logs` (`vibem ci logs`) reads at most five "failed" jobs and counts cancelled ones as failed, in the
// host's order. In a fail-fast matrix (GitHub's default) one job fails and the host cancels its siblings, so five
// cancelled jobs can crowd out the only one that failed. Expected: SPEC §17.44.6, "a run's failed or named jobs with
// their highlights and last lines".
import { describe, expect, it } from 'vitest';
import { readCiLogs } from '../../../../packages/master/src/git/ci-logs.js';

type Git = Parameters<typeof readCiLogs>[0];
const RUN = { id: '7', status: 'completed', conclusion: 'failure' } as unknown as Awaited<ReturnType<Git['ciRun']>>;

/** A run of a matrix with `n` jobs whose last one failed; the host cancelled the others. */
const matrix = (n: number) =>
  ({
    ciRun: () => Promise.resolve(RUN),
    ciRuns: () => Promise.resolve([RUN]),
    ciJobs: () =>
      Promise.resolve(
        Array.from({ length: n }, (_, i) => ({
          id: String(i + 1),
          name: `test (${i + 1})`,
          status: 'completed',
          conclusion: i === n - 1 ? 'failure' : 'cancelled',
        })),
      ),
    ciJobLog: (_repo: string, id: string) => Promise.resolve(`log of job ${id}\n`),
  }) as unknown as Git;

const failedShown = async (n: number) =>
  (await readCiLogs(matrix(n), 'shop', { id: '7' })).jobs.filter((j) => j.conclusion === 'failure').map((j) => j.name);

describe('the logs of a fail-fast matrix', () => {
  it('control: five jobs, the failed one is shown', async () => {
    expect(await failedShown(5)).toEqual(['test (5)']);
  });
  it('eight jobs, the failed one is shown', async () => {
    expect(await failedShown(8)).toEqual(['test (8)']);
  });
});
