import { describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { controlDetail, monitorLines, runState } from './runs.js';

describe('vibem run top (task 183)', () => {
  it('prints header, agent, processes with background marks, ports with previews and children', () => {
    const lines = monitorLines(
      {
        run_id: 'R1',
        node_id: 'N1',
        node_name: 'pi',
        status: 'running',
        collected_at: '2026-11-25T12:01:00.000Z',
        container: { id: 'a', name: 'vibem-run-r1', state: 'running', memory_mb: 300, memory_limit_mb: 1024, pids: 9 },
        processes: [
          {
            pid: 7,
            ppid: 1,
            state: 'S',
            cpu_pct: 12.5,
            rss_mb: 200,
            elapsed_s: 3725,
            cmd: 'claude -p',
            background: false,
          },
          {
            pid: 55,
            ppid: 1,
            state: 'S',
            cpu_pct: 0.4,
            rss_mb: 50,
            elapsed_s: 42,
            cmd: 'node server.js',
            background: true,
          },
        ],
        ports: [{ port: 3000, address: '0.0.0.0', pid: 55 }],
        previews: [{ port: 3000, path: '/api/v1/preview-open/R1/3000', mode: 'origin' }],
        children: [{ id: 'b', name: 'vibem-test-db', image: 'postgres:16', state: 'running', kind: 'test_stack' }],
        agent: {
          last_tool: { name: 'Bash', at: '2026-11-25T12:00:50.000Z' },
          subagent_calls: 2,
          last_event_at: null,
          background: [],
          wake: null,
          waiting: false,
        },
        error: null,
      },
      Date.parse('2026-11-25T12:01:00.000Z'),
    );
    expect(lines).toEqual([
      'run R1 on pi  running  container running, 300/1024 MB, 9 pids',
      'agent: last tool Bash (10s ago), 2 subagent calls',
      'PID     PPID    CPU%   RSS MB  TIME     CMD',
      '7       1       12.5   200     1h02m    claude -p',
      '55      1       0.4    50      42s      [bg] node server.js',
      'port 3000 on 0.0.0.0 (pid 55)  preview /api/v1/preview-open/R1/3000',
      'child vibem-test-db  postgres:16  running  test_stack',
    ]);
  });
});

describe('run stop and show helpers (task 275)', () => {
  it('a still running run says stopping; ended runs show their state; digests are short sha256', async () => {
    const { shortDigest, stopLine } = await import('./runs.js');
    const base = { id: 'R1', status: 'running', reason: null } as never as Run;
    expect(stopLine(base)).toBe('R1 stopping (the node stops the session)');
    expect(stopLine({ ...base, status: 'stopped', reason: 'stopped by owner' } as Run)).toBe(
      'R1 stopped: stopped by owner',
    );
    expect(shortDigest(`vibemachine-run@sha256:${'ab12'.repeat(16)}`)).toBe('sha256:ab12ab12ab12');
    expect(shortDigest(`sha256:${'cd34'.repeat(16)}`)).toBe('sha256:cd34cd34cd34');
  });
});

describe('run control commands (task 184)', () => {
  it('send the control action, print the control state; usage errors for bad input', async () => {
    const { main } = await import('../index.js');
    const { fakeIO } = await import('../../test/io.js');
    const calls: { method: string; url: string; body: unknown }[] = [];
    const run = {
      id: 'R1',
      status: 'running',
      control: { paused_at: '2026-11-26T10:00:00.000Z', max_run_minutes: 90, cpus: 1.5, memory_mb: 2048 },
    };
    const fetch = (url: string, init: { method?: string; body?: string }) => {
      calls.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(init.body) : undefined });
      return Promise.resolve({
        status: 200,
        ok: true,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify(run)),
      });
    };
    const vibem = async (...argv: string[]) => {
      const io = fakeIO({ env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't' }, fetch: fetch as never });
      return { code: await main(argv, io), out: io.stdout, err: io.stderr };
    };
    expect(await vibem('run', 'pause', 'R1')).toMatchObject({
      code: 0,
      out: ['R1 paused since 2026-11-26T10:00:00.000Z, time limit 90 min, 1.5 CPUs, 2048 MB'],
    });
    await vibem('run', 'resume', 'R1');
    await vibem('run', 'kill', 'R1', '42', '--group', '--signal', 'sigkill');
    await vibem('run', 'limit', 'R1', '--cpus', '1.5', '--memory', '2048');
    await vibem('run', 'time', 'R1', '90');
    await vibem('run', 'stop-container', 'R1', 'vibem-test-db');
    await vibem('run', 'stop', 'R1', '--kill');
    expect(await vibem('run', 'steer', 'R1', 'skip the e2e suite')).toMatchObject({
      code: 0,
      out: ['R1 message delivered (the agent sees it at its next turn)'],
    });
    expect(calls.map((c) => [c.method, c.url.replace('http://m/api/v1', ''), c.body])).toEqual([
      ['POST', '/runs/R1/control', { action: 'pause' }],
      ['POST', '/runs/R1/control', { action: 'resume' }],
      ['POST', '/runs/R1/control', { action: 'kill', pid: 42, group: true, signal: 'KILL' }],
      ['POST', '/runs/R1/control', { action: 'limits', cpus: 1.5, memory_mb: 2048 }],
      ['POST', '/runs/R1/control', { action: 'time_limit', max_run_minutes: 90 }],
      ['POST', '/runs/R1/control', { action: 'stop_container', container: 'vibem-test-db' }],
      ['POST', '/runs/R1/stop', { kill: true }],
      ['POST', '/runs/R1/steer', { text: 'skip the e2e suite' }],
    ]);
    expect((await vibem('run', 'limit', 'R1')).code).toBe(2);
    expect((await vibem('run', 'kill', 'R1', '1')).code).toBe(2);
    expect((await vibem('run', 'kill', 'R1', '7', '--signal', 'HUP')).code).toBe(2);
    expect((await vibem('run', 'time', 'R1', '0')).code).toBe(2);
    expect(calls).toHaveLength(8);
  });
});

describe('run show control state (task 318)', () => {
  it('status says how long a running run is paused; a control line lists live limits', () => {
    const now = Date.parse('2026-11-26T10:05:00.000Z');
    const base = {
      id: 'R1',
      status: 'running',
      created_at: '2026-11-26T10:00:00.000Z',
      started_at: '2026-11-26T10:00:00.000Z',
      reason: null,
      control: null,
    } as never as Run;
    expect(runState(base, now)).toBe('running 5m00s');
    expect(controlDetail(base)).toBeUndefined();
    const paused = {
      ...base,
      control: { paused_at: '2026-11-26T10:04:30.000Z', max_run_minutes: 30, cpus: null, memory_mb: 1024 },
    } as Run;
    expect(runState(paused, now)).toBe('running 5m00s, paused 30s');
    expect(controlDetail(paused)).toBe('paused since 2026-11-26T10:04:30.000Z, time limit 30 min, 1024 MB');
    expect(
      controlDetail({
        ...base,
        control: { paused_at: null, max_run_minutes: null, cpus: null, memory_mb: null },
      } as Run),
    ).toBeUndefined();
  });
});
