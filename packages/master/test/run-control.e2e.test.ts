// Manual control of running runs (SPEC §17.29, task 184) through the API on a real master + in-process node: the
// session is a hanging mock CLI (local process), the node's Docker control is a recording fake.
import type { Run, RunControlState } from '@vibem/shared';
import type { RunControl } from '@vibem/node';
import { afterEach, describe, expect, it } from 'vitest';
import { TokenService } from '../src/auth/tokens.js';
import { createWorld, until, type World } from './scenarios/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

function recordingControl(calls: string[]): RunControl {
  return {
    pause: (id) => (calls.push(`pause ${id}`), Promise.resolve()),
    resume: (id) => (calls.push(`resume ${id}`), Promise.resolve()),
    update: (id, l) => (calls.push(`update ${JSON.stringify(l)}`), Promise.resolve()),
    kill: (_id, pid, o) => {
      calls.push(`kill ${pid} ${JSON.stringify(o)}`);
      return pid === 999
        ? Promise.reject(new Error('no process 999 of the run user in the run'))
        : Promise.resolve('exited');
    },
    stopChild: (_id, c) => (calls.push(`stopChild ${c}`), Promise.resolve(c)),
  };
}

async function runningRun(w: World): Promise<Run> {
  w.queue = ['stall'];
  const res = await w.api<Run>('POST', '/projects/demo/runs', { mode: 'dev' });
  expect(res.status).toBe(201);
  return until(() => {
    const r = w.db.repos.runs.get(res.body.id) as Run | undefined;
    return r?.status === 'running' ? r : null;
  });
}

describe('run control (task 184)', () => {
  it(
    'owner and controller control a running run; every action is audited; limits respect the node max',
    { timeout: 60_000 },
    async () => {
      const calls: string[] = [];
      world = await createWorld({ runControl: recordingControl(calls) });
      const w = world;
      const run = await runningRun(w);

      const paused = await w.api<Run>('POST', `/runs/${run.id}/control`, { action: 'pause' });
      expect(paused.status).toBe(200);
      expect(paused.body.control).toMatchObject({ paused_at: expect.any(String) });
      const ctl = new TokenService({ repos: w.db.repos }).create({ scope: `controller:${w.project.id}` }).secret;
      const resumed = await w.api<Run>('POST', `/runs/${run.id}/control`, { action: 'resume' }, ctl);
      expect(resumed.status).toBe(200);
      expect(resumed.body.control).toMatchObject({ paused_at: null });

      const limits = await w.api<Run>('POST', `/runs/${run.id}/control`, {
        action: 'limits',
        cpus: 0.5,
        memory_mb: 768,
      });
      expect(limits.body.control).toMatchObject({ cpus: 0.5, memory_mb: 768 });
      const tooBig = await w.api<{ error: { message: string } }>('POST', `/runs/${run.id}/control`, {
        action: 'limits',
        cpus: 200,
      });
      expect(tooBig.status).toBe(400);
      expect(tooBig.body.error.message).toMatch(/above the node's per-run max \(cpus 200 > /);

      expect((await w.api('POST', `/runs/${run.id}/control`, { action: 'kill', pid: 42, group: true })).status).toBe(
        200,
      );
      const missing = await w.api<{ error: { message: string } }>('POST', `/runs/${run.id}/control`, {
        action: 'kill',
        pid: 999,
      });
      expect(missing.status).toBe(409);
      expect(missing.body.error.message).toMatch(/no process 999/);
      expect(
        (await w.api('POST', `/runs/${run.id}/control`, { action: 'stop_container', container: 'db' })).status,
      ).toBe(200);
      const timed = await w.api<Run>('POST', `/runs/${run.id}/control`, { action: 'time_limit', max_run_minutes: 30 });
      expect(timed.body.control).toMatchObject({ max_run_minutes: 30 });
      // Validation: pid 1 (init) cannot be signalled, unknown actions are rejected.
      expect((await w.api('POST', `/runs/${run.id}/control`, { action: 'kill', pid: 1 })).status).toBe(400);
      expect((await w.api('POST', `/runs/${run.id}/control`, { action: 'explode' })).status).toBe(400);

      expect(calls).toEqual([
        `pause ${run.id}`,
        `resume ${run.id}`,
        'update {"cpus":0.5,"memoryMb":768}',
        'kill 42 {"group":true,"graceMs":5000}',
        'kill 999 {"graceMs":5000}',
        'stopChild db',
      ]);
      const audit = w.db.repos.events.list({ type: 'run.control' });
      expect(audit.map((e) => [e.actor, e.summary.replace(`run ${run.id}: `, '')])).toEqual(
        expect.arrayContaining([
          ['owner', 'paused by owner'],
          [expect.stringMatching(/^controller/), expect.stringMatching(/^resumed by controller/)],
          ['owner', 'limits → 0.5 CPUs, 768 MB by owner'],
          ['owner', 'TERM to process group 42 by owner'],
          ['owner', 'child container db stopped by owner'],
          ['owner', 'time limit → 30 min by owner'],
        ]),
      );
      expect(audit).toHaveLength(6);
      expect((audit[0]!.data as { state: RunControlState }).state).toBeDefined();

      // Kill: at once, no grace period; afterwards the run cannot be controlled.
      const killed = await w.api<Run>('POST', `/runs/${run.id}/stop`, { kill: true });
      expect(killed.status).toBe(200);
      const ended = await w.waitEnded(run.id);
      expect(ended).toMatchObject({ status: 'stopped', reason: 'killed by owner' });
      const late = await w.api<{ error: { details?: { reason?: string } } }>('POST', `/runs/${run.id}/control`, {
        action: 'pause',
      });
      expect(late.status).toBe(409);
    },
  );

  it(
    'a run token cannot control runs; a node without control answers with a clear conflict',
    { timeout: 60_000 },
    async () => {
      world = await createWorld();
      const w = world;
      const run = await runningRun(w);
      const res = await w.api<{ error: { message: string } }>('POST', `/runs/${run.id}/control`, { action: 'pause' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/cannot control runs/);
      const runToken = new TokenService({ repos: w.db.repos }).create({ scope: `run:${run.id}` }).secret;
      expect((await w.api('POST', `/runs/${run.id}/control`, { action: 'pause' }, runToken)).status).toBe(403);
      // Time limits need no runtime control.
      const timed = await w.api<Run>('POST', `/runs/${run.id}/control`, { action: 'time_limit', max_run_minutes: 1 });
      expect(timed.status).toBe(200);
      await w.api('POST', `/runs/${run.id}/stop`, { kill: true });
      await w.waitEnded(run.id);
    },
  );
});
