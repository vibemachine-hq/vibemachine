import { describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { monitorLines } from './runs.js';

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
        agent: { last_tool: { name: 'Bash', at: '2026-11-25T12:00:50.000Z' }, subagent_calls: 2, last_event_at: null },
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
