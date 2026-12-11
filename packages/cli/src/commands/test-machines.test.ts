// `vibem test-machine exec` and job waits cost few API calls (VM-1562): a run that followed scripts by polling every
// half second hit its api_calls guard (3000). The exec follow long-polls (`wait_s`); against a master without the
// long-poll, and in job waits, the polls back off to 5 s.
import { describe, expect, it } from 'vitest';
import { fakeIO, type FakeIO } from '../../test/io.js';
import { main } from '../index.js';
import { EXEC_WAIT_S } from './test-machines.js';

const RUN = '01M9J457JH8YJ49KP65WCR6ESA';
const TM = 'r6esa-1';
const JOB = '01M9J4JOB000000000000000JB';

/**
 * A master with one 60 s script that prints a line every 10 s. `longPoll`: it holds a follow request until the next
 * line, the end or `wait_s` (advancing the fake clock); else it answers at once (a master before VM-1562).
 */
function master(longPoll: boolean): { io: FakeIO; calls: string[] } {
  const calls: string[] = [];
  const endAt = 60_000;
  const fetch = (url: string, init?: { method?: string }) => {
    const u = new URL(url);
    calls.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    let body: unknown;
    if (init?.method === 'POST') body = { job_id: JOB, status: 'running' };
    else {
      const after = Number(u.searchParams.get('after') ?? 0);
      const wait = Number(u.searchParams.get('wait_s') ?? 0) * 1000;
      const lineAt = (after + 1) * 10_000;
      if (longPoll) x.clock.now = Math.min(Math.max(x.clock.now, Math.min(lineAt, endAt, x.clock.now + wait)), endAt);
      const now = x.clock.now;
      const lines = [];
      for (let seq = after + 1; seq * 10_000 <= now && seq <= 6; seq++) lines.push({ seq, line: `out| tick ${seq}` });
      const done = now >= endAt;
      body = {
        job: {
          id: JOB,
          kind: 'test_machine.exec',
          status: done ? 'succeeded' : 'running',
          result: done ? { exit_code: 0 } : null,
          error: null,
        },
        lines,
        more: false,
      };
    }
    return Promise.resolve({
      status: init?.method === 'POST' ? 202 : 200,
      ok: true,
      statusText: 'OK',
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  };
  const x = fakeIO({
    env: { VIBEM_API: 'http://127.0.0.1:3100', VIBEM_TOKEN: 't', VIBEM_RUN_ID: RUN },
    fetch: fetch as never,
  });
  return { io: x, calls };
}

describe('vibem test-machine exec follows with few API calls (VM-1562)', () => {
  it('a 60 s script: one start and a handful of long-polls, every line printed once', async () => {
    const { io, calls } = master(true);
    expect(await main(['test-machine', 'exec', TM, '--', 'sleep 60'], io)).toBe(0);
    expect(io.stdout).toEqual(['tick 1', 'tick 2', 'tick 3', 'tick 4', 'tick 5', 'tick 6']);
    const polls = calls.filter((c) => c.startsWith('GET'));
    expect(polls.length).toBeLessThanOrEqual(7);
    expect(polls.every((c) => c.includes(`wait_s=${EXEC_WAIT_S}`))).toBe(true);
    // It never sleeps between long-polls.
    expect(io.clock.slept).toEqual([]);
    // 200 such scripts stay far below the api_calls guard (3000).
    expect(200 * calls.length).toBeLessThan(3000 / 2);
  });

  it('against a master without the long-poll it backs off to 5 s instead of polling every half second', async () => {
    const { io, calls } = master(false);
    expect(await main(['test-machine', 'exec', TM, '--', 'sleep 60'], io)).toBe(0);
    expect(io.stdout).toHaveLength(6);
    expect(Math.min(...io.clock.slept)).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...io.clock.slept)).toBe(5000);
    // ~120 requests before (every 500 ms); now at most one per second at first, then one per 5 s.
    expect(calls.filter((c) => c.startsWith('GET')).length).toBeLessThanOrEqual(20);
  });
});

describe('job waits poll from 1 s up to 5 s (VM-1562)', () => {
  it('a 60 s job followed with --wait costs about 20 polls, not 120', async () => {
    const calls: string[] = [];
    const job = () => ({
      id: JOB,
      kind: 'backup',
      status: x.clock.now >= 60_000 ? 'succeeded' : 'running',
      progress: { percent: Math.min(100, x.clock.now / 600), message: '' },
      attempts: 1,
      max_attempts: 1,
      error: null,
      result: {},
      created_at: '2026-12-11T00:00:00Z',
      started_at: '2026-12-11T00:00:00Z',
      ended_at: null,
    });
    const fetch = (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      return Promise.resolve({
        status: init?.method === 'POST' ? 202 : 200,
        ok: true,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify(job())),
      });
    };
    const x = fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:3100', VIBEM_TOKEN: 't' }, fetch: fetch as never });
    const { follow } = await import('./ops.js');
    const ctx = {
      io: x,
      json: true,
      int: () => undefined,
      out: () => undefined,
      print: () => undefined,
      call: (_op: string, input: { params: { id: string } }) =>
        x.fetch!(`http://127.0.0.1:3100/api/v1/jobs/${input.params.id}`, { method: 'GET', headers: {} }).then(
          async (r) => JSON.parse(await r.text()),
        ),
    };
    expect(await follow(ctx as never, job() as never, { quiet: true })).toBe(0);
    expect(calls.length).toBeLessThanOrEqual(20);
    expect(Math.min(...x.clock.slept)).toBe(1000);
    expect(Math.max(...x.clock.slept)).toBe(5000);
  });
});
