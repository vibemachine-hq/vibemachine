// The real facts behind the doctor checks (tasks VM-121, VM-126): job results, provider and DNS checks with timeouts.
import type { Job } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { checkGitProvider, jobQueueFacts, lastToolPreinstall, previewDnsFacts } from './live.js';

const job = (over: Partial<Job>) =>
  ({
    node_id: 'N1',
    status: 'succeeded',
    result: null,
    error: null,
    ended_at: null,
    created_at: '2026-11-29T00:00:00Z',
    ...over,
  }) as Job;

describe('lastToolPreinstall', () => {
  it("the node's newest finished pass: failed tools with their errors, the rest counted ok", () => {
    const jobs = [
      job({ ended_at: '2026-11-28T00:00:00Z', result: { tools: { gh: { outcome: 'failed', error: 'old' } } } }),
      job({
        ended_at: '2026-11-29T01:00:00Z',
        result: {
          tools: {
            gh: { outcome: 'failed', error: 'npm 404' },
            jq: { outcome: 'present' },
            uv: { outcome: 'installed' },
          },
        },
      }),
      job({ node_id: 'N2', ended_at: '2026-11-30T00:00:00Z' }),
      job({ status: 'running', created_at: '2026-11-30T00:00:00Z' }),
    ];
    expect(lastToolPreinstall(jobs, 'N1')).toEqual({
      finished_at: '2026-11-29T01:00:00Z',
      ok: 2,
      failed: [{ name: 'gh', error: 'npm 404' }],
    });
    expect(lastToolPreinstall(jobs, 'N3')).toBeNull();
    expect(lastToolPreinstall([job({ status: 'failed', error: 'node went away' })], 'N1')?.failed).toEqual([
      { name: 'preinstall', error: 'node went away' },
    ]);
  });
});

describe('checkGitProvider / previewDnsFacts', () => {
  it('a provider error or a hang becomes a failed result, never a throw', async () => {
    expect(await checkGitProvider({ check: () => Promise.resolve({ ok: true, error: null }) }, 'gitea')).toEqual({
      name: 'gitea',
      ok: true,
    });
    expect(await checkGitProvider({ check: () => Promise.reject(new Error('ECONNREFUSED')) }, 'gitea')).toEqual({
      name: 'gitea',
      ok: false,
      error: 'ECONNREFUSED',
    });
    const hung = await checkGitProvider({ check: () => new Promise(() => {}) }, 'gitea', 20);
    expect(hung).toMatchObject({ ok: false, error: 'no answer within 0.02 s' });
  });

  it('preview DNS: off from the source, a hung lookup times out', async () => {
    expect(
      await previewDnsFacts({
        checkDns: () => Promise.resolve({ source: 'off', ok: false, host: null, message: 'off' }),
      }),
    ).toMatchObject({ off: true });
    expect(await previewDnsFacts({ checkDns: () => new Promise(() => {}) }, 20)).toMatchObject({
      off: false,
      ok: false,
      message: expect.stringContaining('no answer'),
    });
  });
});

describe('jobQueueFacts (VM-164)', () => {
  it('job queue: runnable queued master jobs with their waiting time; node jobs and backoffs do not count', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const job = (over: Record<string, unknown>) =>
      ({
        id: 'J',
        kind: 'gc',
        status: 'queued',
        runs_on: 'master',
        created_at: '2026-12-01T11:40:00Z',
        next_attempt_at: null,
        ...over,
      }) as never;
    const facts = jobQueueFacts(
      [
        job({ id: 'J1' }),
        job({ id: 'J2', runs_on: 'node' }),
        job({ id: 'J3', next_attempt_at: '2026-12-01T12:05:00Z' }),
        job({ id: 'J4', next_attempt_at: '2026-12-01T11:55:00Z' }),
        job({ id: 'J5', status: 'running' }),
      ],
      now,
    );
    expect(facts).toEqual({
      queued: [
        { id: 'J1', kind: 'gc', age_ms: 20 * 60_000 },
        { id: 'J4', kind: 'gc', age_ms: 5 * 60_000 },
      ],
      running: 1,
    });
  });
});
