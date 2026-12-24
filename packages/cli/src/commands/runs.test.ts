import { describe, expect, it } from 'vitest';
import type { Run } from '@vibem/shared';
import { controlDetail, memoryUsed, monitorLines, pauseLines, pidsUsed, reviewQueueLines, runState } from './runs.js';
import { drainLines } from './admin.js';

describe('vibem run show memory (task VM-441)', () => {
  const limits = { cpus: 2, memory_mb: 4096, pids: 1024, disk_gb: 20 };
  it('peak of the limit after the run, killed for memory, a dash from older nodes, nothing while it runs', () => {
    const ended = { ended_at: '2026-12-02T08:00:00.000Z', resources: { limits, requests: limits } };
    expect(memoryUsed({ ...ended, resources_used: { peak_memory_mb: 3900.4, limit_mb: 4096, oom: false } })).toBe(
      'peak 3900 MB of 4096 MB',
    );
    expect(memoryUsed({ ...ended, resources_used: { peak_memory_mb: 4096, limit_mb: 4096, oom: true } })).toBe(
      'peak 4096 MB of 4096 MB (killed for memory)',
    );
    expect(memoryUsed({ ...ended, resources_used: null })).toBe('peak — of 4096 MB');
    expect(memoryUsed({ ...ended, ended_at: null, resources_used: null })).toBeUndefined();
  });
});

describe('vibem run show pids (VM-758)', () => {
  const limits = { cpus: 2, memory_mb: 4096, pids: 1024, disk_gb: 20 };
  const ended = { ended_at: '2026-12-05T08:00:00.000Z', resources: { limits, requests: limits } };
  const used = { peak_memory_mb: 100, limit_mb: 4096, oom: false };
  it('peak of the limit, the limit hit with its config key, nothing from older nodes or while it runs', () => {
    expect(pidsUsed({ ...ended, resources_used: { ...used, pids_peak: 912, pids_limit: 4096, pids_refused: 0 } })).toBe(
      'peak 912 of 4096',
    );
    expect(pidsUsed({ ...ended, resources_used: { ...used, pids_peak: 1024, pids_refused: 3 } })).toBe(
      'peak 1024 of 1024 (limit hit: 3 refused — raise resources.limits.pids)',
    );
    expect(pidsUsed({ ...ended, resources_used: { ...used, pids_peak: null, pids_limit: 512 } })).toBe('peak — of 512');
    expect(pidsUsed({ ...ended, resources_used: used })).toBeUndefined();
    expect(pidsUsed({ ...ended, ended_at: null, resources_used: { ...used, pids_peak: 5 } })).toBeUndefined();
  });
});

describe('vibem run top (task 183)', () => {
  it('prints header, agent, processes with background marks, ports with previews and children', () => {
    const lines = monitorLines(
      {
        run_id: 'R1',
        node_id: 'N1',
        node_name: 'pi',
        status: 'running',
        collected_at: '2026-11-25T12:01:00.000Z',
        container: {
          id: 'a',
          name: 'vibem-run-r1',
          state: 'running',
          memory_mb: 300,
          memory_limit_mb: 1024,
          memory_peak_mb: 700,
          pids: 9,
        },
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
      'run R1 on pi  running  container running, 300/1024 MB (peak 700 MB), 9 pids',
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
    // A stop that waits for a disconnected node (VM-2014).
    const pending = { ...base, stamps: { stop_pending: { reason: 'stopped by owner', actor: 'owner', kill: false } } };
    expect(stopLine(pending as never)).toBe(
      'R1 stopping: the node is not connected or did not answer; the stop is sent again',
    );
    expect(stopLine({ ...base, status: 'stopped', reason: 'stopped by owner' } as Run)).toBe(
      'R1 stopped: stopped by owner',
    );
    // Finish and stop (VM-1713).
    const finishing = {
      ...base,
      stamps: {
        finish_request: {
          actor: 'owner',
          reason: 'requested by owner',
          task_key: 'VM-7',
          at: '2026-12-12T10:00:00.000Z',
          until: '2026-12-12T10:30:00.000Z',
        },
      },
    } as never as Run;
    expect(stopLine(finishing)).toBe(
      'R1 finishing VM-7: stops after this task (requested by owner; soft stop at 2026-12-12T10:30:00.000Z)',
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
    expect(await vibem('run', 'sleep', 'R1')).toMatchObject({
      code: 0,
      out: ['R1 goes to sleep after its current turn — the next message wakes it'],
    });
    await vibem('run', 'kill', 'R1', '42', '--group', '--signal', 'sigkill');
    await vibem('run', 'limit', 'R1', '--cpus', '1.5', '--memory', '2048');
    await vibem('run', 'time', 'R1', '90');
    await vibem('run', 'stop-container', 'R1', 'vibem-test-db');
    await vibem('run', 'stop', 'R1', '--kill');
    await vibem('run', 'stop', 'R1', '--finish');
    await vibem('run', 'stop', 'R1', '--cancel-finish');
    expect(await vibem('run', 'steer', 'R1', 'skip the e2e suite')).toMatchObject({
      code: 0,
      out: ['R1 message delivered (the agent sees it at its next turn)'],
    });
    expect(calls.map((c) => [c.method, c.url.replace('http://m/api/v1', ''), c.body])).toEqual([
      ['POST', '/runs/R1/control', { action: 'pause' }],
      ['POST', '/runs/R1/control', { action: 'resume' }],
      ['POST', '/runs/R1/control', { action: 'sleep' }],
      ['POST', '/runs/R1/control', { action: 'kill', pid: 42, group: true, signal: 'KILL' }],
      ['POST', '/runs/R1/control', { action: 'limits', cpus: 1.5, memory_mb: 2048 }],
      ['POST', '/runs/R1/control', { action: 'time_limit', max_run_minutes: 90 }],
      ['POST', '/runs/R1/control', { action: 'stop_container', container: 'vibem-test-db' }],
      ['POST', '/runs/R1/stop', { kill: true }],
      ['POST', '/runs/R1/stop', { finish: true }],
      ['POST', '/runs/R1/stop', { cancel_finish: true }],
      ['POST', '/runs/R1/steer', { text: 'skip the e2e suite' }],
    ]);
    expect((await vibem('run', 'limit', 'R1')).code).toBe(2);
    expect((await vibem('run', 'kill', 'R1', '1')).code).toBe(2);
    expect((await vibem('run', 'kill', 'R1', '7', '--signal', 'HUP')).code).toBe(2);
    expect((await vibem('run', 'time', 'R1', '0')).code).toBe(2);
    expect((await vibem('run', 'stop', 'R1', '--kill', '--finish')).code).toBe(2);
    expect(calls).toHaveLength(11);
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

describe('waiting state and background tasks (task VM-241)', () => {
  const now = Date.parse('2026-12-01T22:48:00.000Z');
  const wakeAt = '2026-12-01T23:05:00.000Z';
  const local = (iso: string) => {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const activity = {
    last_tool: { name: 'ScheduleWakeup', at: '2026-12-01T22:41:00.000Z' },
    subagent_calls: 0,
    last_event_at: '2026-12-01T22:41:00.000Z',
    background: [
      {
        id: 'toolu_1',
        task_id: 'bzr7ncchj',
        tool: 'Bash',
        description: 'Run the full quality gate',
        command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
        status: 'running' as const,
        started_at: '2026-12-01T22:40:00.000Z',
        ended_at: null,
        exit_code: null,
        output_path: '/tmp/x.output',
        summary: null,
      },
      {
        id: 'toolu_0',
        task_id: 'a1',
        tool: 'Bash',
        description: null,
        command: 'pnpm build',
        status: 'failed' as const,
        started_at: '2026-12-01T22:30:00.000Z',
        ended_at: '2026-12-01T22:31:05.000Z',
        exit_code: 2,
        output_path: null,
        summary: null,
      },
    ],
    wake: { at: wakeAt, reason: 'waiting for the full gate' },
    waiting: true,
  };

  it('formats the waiting line and one line per background task; nothing while the session works', async () => {
    const { waitingText, backgroundLines } = await import('./runs.js');
    expect(waitingText(activity, now)).toBe(
      `waiting · background: Run the full quality gate · wakes at ${local(wakeAt)} (in 17 min) — waiting for the full gate`,
    );
    expect(waitingText({ ...activity, waiting: false }, now)).toBeUndefined();
    expect(waitingText({ ...activity, wake: { at: '2026-12-02T00:20:00.000Z', reason: null } }, now)).toMatch(
      /wakes at \d\d:\d\d \(in 1h32\)$/,
    );
    expect(backgroundLines(activity, now)).toEqual([
      '[running 8m00s] Run the full quality gate — scripts/gate.sh > /tmp/gate.log 2>&1',
      '[failed, exit 2, 1m05s] pnpm build',
    ]);
  });

  it('a finished session waiting for its leftovers says so with the kill time, then that they were killed (VM-966)', async () => {
    const { waitingText } = await import('./runs.js');
    const until = new Date(now + 4 * 60_000).toISOString();
    const left = { until, commands: ['until ! pgrep -f "tsc -b" >/dev/null; do sleep 3; done'], killed_at: null };
    expect(waitingText({ ...activity, waiting: false, leftover: left }, now)).toBe(
      `finished, waiting for 1 leftover background command (kills at ${local(until)}, in 4 min): until ! pgrep -f "tsc -b" >/dev/null; do sleep 3; done`,
    );
    expect(waitingText({ ...activity, leftover: { until, commands: [], killed_at: null } }, now)).toBe(
      `finished, waiting for the session to exit (kills at ${local(until)}, in 4 min)`,
    );
    expect(waitingText({ ...activity, leftover: { ...left, killed_at: until } }, now)).toMatch(
      /^finished; leftover background commands killed at \d\d:\d\d: until ! pgrep/,
    );
  });

  it('vibem run show / run ls / run top show the waiting state and background tasks', async () => {
    const { main } = await import('../index.js');
    const { fakeIO } = await import('../../test/io.js');
    const { monitorLines } = await import('./runs.js');
    const run = {
      id: '01M8Q7DF000000000000000000',
      mode: 'dev',
      status: 'running',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      task_ids: [],
      project_id: null,
      node_id: null,
      account_id: null,
      created_at: '2026-12-01T22:00:00.000Z',
      started_at: new Date(Date.now() - 60_000).toISOString(),
      ended_at: null,
      branches: {},
      commits: [],
      usage: { input: 0, output: 0, cache_read: 0 },
      stamps: { mcp: [], account_reason: 'claude-b by balanced: claude-b 0.34 · claude-a 0.60' },
      control: null,
      session_ref: null,
      as_root: false,
    };
    const live = {
      ...activity,
      wake: { at: new Date(Date.now() + 17 * 60_000 + 20_000).toISOString(), reason: 'gate' },
    };
    const urls: string[] = [];
    const fetch = (url: string) => {
      urls.push(url.replace('http://m/api/v1', ''));
      const body = url.includes('/activity')
        ? { run_id: run.id, status: 'running', ...live }
        : url.includes('/runs?') || url.endsWith('/runs')
          ? { items: [run], next_cursor: null }
          : run;
      return Promise.resolve({
        status: 200,
        ok: true,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify(body)),
      });
    };
    const vibem = async (...argv: string[]) => {
      const io = fakeIO({ env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't' }, fetch: fetch as never });
      return { code: await main(argv, io), out: io.stdout.join('\n') };
    };
    const show = await vibem('run', 'show', run.id);
    expect(show.code).toBe(0);
    expect(show.out).toMatch(
      /waiting: waiting · background: Run the full quality gate · wakes at \d\d:\d\d \(in 17 min\) — gate/,
    );
    expect(show.out).toContain('[failed, exit 2, 1m05s] pnpm build');
    // Why the account (VM-968).
    expect(show.out).toMatch(/account choice:\s+claude-b by balanced: claude-b 0\.34 · claude-a 0\.60/);
    const ls = await vibem('run', 'ls');
    expect(ls.code).toBe(0);
    expect(ls.out).toMatch(/running \w+, waiting · background: Run the full quality gate · wakes at \d\d:\d\d/);
    expect(urls).toContain(`/runs/${run.id}/activity`);
    // Research runs (VM-224): the list filters by the side mode like any other.
    expect((await vibem('run', 'ls', '--mode', 'research')).code).toBe(0);
    expect(urls.some((u) => u.startsWith('/runs?') && u.includes('mode=research'))).toBe(true);
    // run top: the monitor's agent carries the same activity.
    const lines = monitorLines(
      {
        run_id: run.id,
        node_id: 'N',
        node_name: 'pi',
        status: 'running',
        collected_at: new Date(now).toISOString(),
        container: null,
        processes: [],
        ports: [],
        previews: [],
        children: [],
        agent: activity,
        error: null,
      },
      now,
    );
    expect(lines).toContain(
      `waiting · background: Run the full quality gate · wakes at ${local(wakeAt)} (in 17 min) — waiting for the full gate`,
    );
    expect(lines).toContain(
      'background [running 8m00s] Run the full quality gate — scripts/gate.sh > /tmp/gate.log 2>&1',
    );
  });
});

describe('review queue in run mode (VM-2126)', () => {
  it('names the count and the limit, and that dev is paused at it', () => {
    expect(reviewQueueLines(undefined)).toEqual([]);
    expect(reviewQueueLines({ review: 3, limit: 15, full: false })).toEqual(['review queue: 3 in review, limit 15']);
    expect(reviewQueueLines({ review: 15, limit: 15, full: true })).toEqual([
      'review queue: 15 in review, limit 15  dev paused: test runs verify first',
    ]);
  });
});

describe('pause points in run mode / run scheduler (VM-175)', () => {
  it('names the point that paused the project and the pending ones', () => {
    expect(pauseLines(undefined)).toEqual([]);
    const pause = {
      paused_by: 'after milestone M5',
      pending: [
        { id: '01J00000000000000000000001', label: 'after VM-12 done', focus: true },
        { id: '01J00000000000000000000002', label: 'after VM-13 review', focus: false },
      ],
    };
    expect(pauseLines(pause)).toEqual([
      'paused by pause point: after milestone M5 (vibem project resume)',
      'pause points: after VM-12 done [focus] · after VM-13 review',
    ]);
    // The scheduler's reason already names the point.
    expect(pauseLines(pause, true)).toEqual(['pause points: after VM-12 done [focus] · after VM-13 review']);
  });
});

describe('pause after cycle in run mode / project pause --after-cycle (VM-945)', () => {
  const draining = {
    id: '01J00000000000000000000003',
    since: '2026-12-06T18:00:00.000Z',
    fixups: 'leave' as const,
    waiting: ['dev run ABC123 running (VM-12)', 'VM-13 in review, waits for a test run'],
  };
  it('says the project drains and what it waits for', () => {
    expect(pauseLines({ paused_by: null, pending: [], draining })).toEqual([
      'draining since 2026-12-06T18:00:00.000Z: no new tasks, pauses when the cycle ends; waits for: ' +
        'dev run ABC123 running (VM-12); VM-13 in review, waits for a test run (cancel: vibem project resume)',
    ]);
  });
  it('prints the drain a pause --after-cycle started, or the pause when nothing was in flight', () => {
    const point = {
      id: draining.id,
      project_id: '01J00000000000000000000004',
      trigger: { kind: 'cycle' as const, task_ids: [], fixups: 'leave' as const },
      label: 'after this cycle (2 tasks in flight)',
      focus: false,
      allow: [],
      recurring: false,
      created_by: 'owner',
      created_at: draining.since,
      fired_at: null,
      waiting: draining.waiting,
    };
    expect(drainLines(point)).toEqual([
      'draining after this cycle (2 tasks in flight): no new tasks; the project pauses when the cycle ends (cancel: vibem project resume)',
      'waits for:',
      '  dev run ABC123 running (VM-12)',
      '  VM-13 in review, waits for a test run',
    ]);
    expect(drainLines({ ...point, label: 'after this cycle (0 tasks in flight)', fired_at: draining.since })).toEqual([
      'nothing in flight: the project is paused (after this cycle (0 tasks in flight))',
    ]);
  });
});

describe('run start --mode (VM-1841)', () => {
  it('research and design are task types: refused with a hint, nothing sent; the work modes start', async () => {
    const { main } = await import('../index.js');
    const { fakeIO } = await import('../../test/io.js');
    const calls: { method: string; url: string; body: unknown }[] = [];
    const fetch = (url: string, init: { method?: string; body?: string }) => {
      calls.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(init.body) : undefined });
      const run = { id: 'R1', mode: 'dev', status: 'queued', provider: 'claude', model: 'claude-opus-5-5' };
      return Promise.resolve({
        status: 201,
        ok: true,
        statusText: 'Created',
        text: () => Promise.resolve(JSON.stringify(run)),
      });
    };
    const vibem = async (...argv: string[]) => {
      const io = fakeIO({
        env: { VIBEM_API: 'http://m', VIBEM_TOKEN: 't', VIBEM_PROJECT: 'shop' },
        fetch: fetch as never,
      });
      return { code: await main(argv, io), out: io.stdout, err: io.stderr };
    };
    for (const mode of ['research', 'design']) {
      const r = await vibem('run', 'start', '--mode', mode);
      expect(r.code).toBe(2);
      const err = r.err.join('\n');
      expect(err).toContain(`${mode} is a task type, not a run mode`);
      expect(err).toContain(`task_types.${mode}`);
      expect(err).toContain('vibem run start --task <KEY>');
    }
    expect((await vibem('run', 'start', '--mode', 'deploy')).err.join('\n')).toContain(
      '--mode must be dev, test or merge',
    );
    expect(calls).toHaveLength(0);
    expect((await vibem('run', 'start', '--mode', 'dev')).code).toBe(0);
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['POST', 'http://m/api/v1/projects/shop/runs', { mode: 'dev' }],
    ]);
  });
});
