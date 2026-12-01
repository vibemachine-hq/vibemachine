// The real facts behind the doctor checks (tasks VM-121, VM-126): job results, provider and DNS checks with timeouts.
import type { Job } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  checkGitProvider,
  environmentHealthFacts,
  jobQueueFacts,
  lastToolPreinstall,
  previewDnsFacts,
} from './live.js';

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

describe('environmentHealthFacts / jobQueueFacts (VM-164)', () => {
  it('probes deployed environments with a health URL; deploying ones and never-deployed ones are not probed', async () => {
    const env = (id: string, url: string | null) => ({
      id,
      name: id.toLowerCase(),
      project: 'shop',
      health: url ? { url } : null,
    });
    const history: Record<string, { status: 'succeeded' | 'failed' | 'running' | 'queued' }[]> = {
      E1: [{ status: 'succeeded' }],
      E2: [{ status: 'running' }, { status: 'succeeded' }],
      E3: [{ status: 'failed' }],
      E4: [{ status: 'succeeded' }],
      E5: [{ status: 'succeeded' }],
    };
    const asked: string[] = [];
    const fake = (async (url: string) => {
      asked.push(url);
      if (url.includes('down')) throw new Error('connect ECONNREFUSED');
      return new Response('', { status: url.includes('502') ? 502 : 200 });
    }) as typeof fetch;
    const facts = await environmentHealthFacts(
      [
        env('E1', 'http://ok/health'),
        env('E2', 'http://ok2/health'),
        env('E3', 'http://never/health'),
        env('E4', 'http://down/h'),
        env('E5', 'http://502/h'),
        env('E6', null),
      ],
      (id) => history[id] ?? [],
      fake,
    );
    expect(facts.map((f) => [f.id, f.state, f.detail])).toEqual([
      ['E1', 'ok', 'HTTP 200'],
      ['E2', 'deploying', 'deployment in progress'],
      ['E4', 'bad', 'connect ECONNREFUSED'],
      ['E5', 'bad', 'HTTP 502 (expected 200)'],
    ]);
    expect(asked).toEqual(['http://ok/health', 'http://down/h', 'http://502/h']);
  });

  it('a hanging health URL times out instead of holding the watch', async () => {
    const hang = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
      )) as typeof fetch;
    const [f] = await environmentHealthFacts(
      [{ id: 'E1', name: 'dev', project: 'shop', health: { url: 'http://slow/h' } }],
      () => [{ status: 'succeeded' }],
      hang,
      50,
    );
    expect(f).toMatchObject({ state: 'bad', detail: 'no answer within 0.05 s' });
  });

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
