// CLI waits (task VM-809): run, node, provision, job and artifact waits against a real test master, on the fake clock
// (each `sleep` advances it; a hook changes the master's state after a given number of polls).
import type { Job } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO, type FakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let projectId: string;
beforeAll(async () => {
  m = await startTestMaster();
  projectId = m.db.repos.projects.create({ slug: 'demo', name: 'Demo' }).id;
});
afterAll(async () => {
  await m.close();
});

/** Runs vibem; `change` runs once before the `at`-th sleep (default 1), i.e. after `at` polls. */
async function vibem(argv: string[], hooks: { at?: number; change?: () => void | Promise<void> } = {}) {
  const io: FakeIO = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const sleep = io.sleep!;
  let sleeps = 0;
  io.sleep = async (ms) => {
    sleeps++;
    if (hooks.change && sleeps === (hooks.at ?? 1)) await hooks.change();
    return sleep(ms);
  };
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

const newRun = (status: string) =>
  m.db.repos.runs.create({
    project_id: projectId,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never);

describe('vibem run wait', () => {
  it('waits until the run ended and prints its final status line (exit 0)', async () => {
    const run = newRun('running');
    const r = await vibem(['run', 'wait', run.id], {
      at: 3,
      change: () => void m.db.repos.runs.update(run.id, { status: 'succeeded' } as never),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toEqual([`run ${run.id} succeeded`]);
    // Progress goes to stderr; polls back off from 1 s ×1.5.
    expect(r.err).toEqual([`run ${run.id} succeeded`]);
    expect(r.io.clock.slept).toEqual([1000, 1500, 2250]);
  });

  it('--until running; exit 1 on timeout with the current status', async () => {
    const run = newRun('queued');
    const t = await vibem(['run', 'wait', run.id, '--until', 'running', '--timeout', '30']);
    expect(t.code).toBe(1);
    expect(t.out).toEqual([`run ${run.id} queued`]);
    expect(t.err.at(-1)).toBe(`vibem: not reached after 30s: run ${run.id} queued`);
    // The interval grows to 10 s and the last sleep is cut to the deadline.
    expect(t.io.clock.slept.reduce((a, b) => a + b, 0)).toBe(30_000);
    expect(Math.max(...t.io.clock.slept)).toBeLessThanOrEqual(10_000);

    const ok = await vibem(['run', 'wait', run.id, '--until', 'running', '--json'], {
      change: () => void m.db.repos.runs.update(run.id, { status: 'running' } as never),
    });
    expect(ok.code).toBe(0);
    const res = JSON.parse(ok.out.join('\n')) as { outcome: string; state: string; item: { id: string } };
    expect(res).toMatchObject({ outcome: 'reached', state: `run ${run.id} running`, item: { id: run.id } });
  });

  it('--step: until a system log step finished (VM-1769); a failed step exits 1 at once', async () => {
    const run = newRun('running');
    const entry = (state: 'started' | 'ok' | 'failed', detail: string | null = null) =>
      m.db.repos.runLog.append({
        run_id: run.id,
        step: 'push',
        state,
        at: new Date().toISOString(),
        duration_ms: null,
        source: 'node',
        detail,
        output: null,
        hint: null,
      });
    entry('started');
    const r = await vibem(['run', 'wait', run.id, '--step', 'push'], {
      at: 2,
      change: () => void entry('ok', 'pushed vibem/run-x'),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toEqual([`run ${run.id} running, step push ok: pushed vibem/run-x`]);
    expect(r.err).toEqual([`run ${run.id} running, step push ok: pushed vibem/run-x`]);
    entry('failed', 'remote refused');
    const failed = await vibem(['run', 'wait', run.id, '--step', 'push']);
    expect(failed.code).toBe(1);
    expect(failed.err.at(-1)).toBe(
      `vibem: can no longer be reached: run ${run.id} running, step push failed: remote refused`,
    );
    expect((await vibem(['run', 'wait', run.id, '--step', 'gate'])).code).toBe(2);
  });

  it('stops early when the state can no longer be reached', async () => {
    const run = newRun('failed');
    const r = await vibem(['run', 'wait', run.id, '--until', 'running']);
    expect(r.code).toBe(1);
    expect(r.err.at(-1)).toBe(`vibem: can no longer be reached: run ${run.id} failed`);
    expect(r.io.clock.slept).toEqual([]);
    expect((await vibem(['run', 'wait', run.id, '--until', 'sleeping'])).code).toBe(2);
  });
});

describe('vibem node wait', () => {
  /** A joined node whose agent connected: one that never did reads `unreachable` (VM-2375). */
  const connectedNode = (name: string) => {
    const node = m.db.repos.nodes.create({ name, arch: 'amd64' } as never);
    m.db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString() } as never);
  };

  it('waits until a node joined and is online', async () => {
    const r = await vibem(['node', 'wait', 'deck', '--timeout', '60'], {
      at: 2,
      change: () => connectedNode('deck'),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toEqual(['node deck ready']);
    expect(r.err).toEqual(['node deck ready']);
  });

  it('exit 1 on timeout: a node that never joins, or not in the status asked for', async () => {
    const never = await vibem(['node', 'wait', 'ghost', '--timeout', '5']);
    expect(never.code).toBe(1);
    expect(never.err.at(-1)).toBe('vibem: not reached after 5s: node ghost not joined yet');
    connectedNode('pier');
    const status = await vibem(['node', 'wait', 'pier', '--status', 'cordoned', '--timeout', '5']);
    expect(status.code).toBe(1);
    expect(status.out).toEqual(['node pier ready']);
  });
});

describe('vibem provision wait', () => {
  function session() {
    const token = m.db.repos.provisionTokens.create({
      name: 'box',
      hash: Math.random().toString(36),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      created_by: 'owner',
    });
    const probe = m.db.repos.probes.create({
      name: `box-${Math.random().toString(36).slice(2, 8)}`,
      hostname: 'box',
      arch: 'arm64',
      os: 'debian',
      version: '1',
      hash: Math.random().toString(36),
      provision_token_id: token.id,
    } as never);
    return m.db.repos.provisionSessions.create({ probe_id: probe.id, created_by: 'owner' });
  }
  const step = (id: string, status: string) => ({
    id,
    title: `step ${id}`,
    why: '',
    changes: '',
    danger: [],
    rollback: null,
    status,
    approved_at: null,
    started_at: null,
    finished_at: null,
    note: null,
  });
  const plan = (statuses: string[]) => ({
    summary: 'join',
    steps: statuses.map((s, i) => step(`s${i + 1}`, s)),
    proposed_at: new Date().toISOString(),
    approved_at: null,
    approved_by: null,
  });

  it('--state: waits for the session state; times out with the current one', async () => {
    const s = session();
    const r = await vibem(['provision', 'wait', s.id, '--state', 'awaiting_approval'], {
      change: () => void m.db.repos.provisionSessions.update(s.id, { status: 'awaiting_approval' } as never),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toEqual([`provision ${s.id} awaiting_approval`]);
    const t = await vibem(['provision', 'wait', s.id, '--timeout', '3']);
    expect(t.code).toBe(1);
    expect(t.err.at(-1)).toBe(`vibem: not reached after 3s: provision ${s.id} awaiting_approval`);
  });

  it('--step n: waits until the step is done; a failed step ends the wait', async () => {
    const s = session();
    m.db.repos.provisionSessions.update(s.id, { status: 'executing', plan: plan(['done', 'running']) } as never);
    const r = await vibem(['provision', 'wait', s.id, '--step', '2'], {
      at: 2,
      change: () => void m.db.repos.provisionSessions.update(s.id, { plan: plan(['done', 'done']) } as never),
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out).toEqual([`provision ${s.id} executing, step s2 done: step s2`]);
    m.db.repos.provisionSessions.update(s.id, { plan: plan(['done', 'done', 'running']) } as never);
    const t = await vibem(['provision', 'wait', s.id, '--step', 's3', '--timeout', '2']);
    expect(t.code).toBe(1);
    expect(t.out).toEqual([`provision ${s.id} executing, step s3 running: step s3`]);
    m.db.repos.provisionSessions.update(s.id, { plan: plan(['done', 'done', 'failed']) } as never);
    const failed = await vibem(['provision', 'wait', s.id, '--step', '3']);
    expect(failed.code).toBe(1);
    expect(failed.err.at(-1)).toMatch(/can no longer be reached: .* step s3 failed/);
    expect((await vibem(['provision', 'wait', s.id, '--step', '1', '--state', 'done'])).code).toBe(2);
  });
});

describe('vibem job wait', () => {
  it('follows a job to its end (exit 0 when it succeeded) and times out (exit 1)', async () => {
    const jobs = m.app.jobs!;
    let release: () => void = () => undefined;
    jobs.register('waitable', () => new Promise<void>((resolve) => (release = resolve)));
    jobs.register(
      'stuck',
      ({ signal }) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    const job = jobs.enqueue({ kind: 'waitable', scope: 'global', max_attempts: 1, created_by: 'owner' }).job;
    const r = await vibem(['job', 'wait', job.id], {
      at: 2,
      change: async () => {
        release();
        for (let i = 0; i < 200 && jobs.load(job.id).status !== 'succeeded'; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
    });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out.at(-1)).toMatch(new RegExp(`^${job.id} {2}waitable {2}succeeded`));

    const stuck: Job = jobs.enqueue({ kind: 'stuck', scope: 'global', max_attempts: 1, created_by: 'owner' }).job;
    const t = await vibem(['job', 'wait', stuck.id, '--timeout', '2']);
    expect(t.code).toBe(1);
    expect(t.err.at(-1)).toMatch(/is still (queued|running) after 2s/);
    jobs.cancel(jobs.load(stuck.id), 'owner');
  });
});

describe('vibem artifact wait', () => {
  it('waits until an artifact matching the glob is linked to the task; times out otherwise', async () => {
    const task = await vibem(['task', 'add', 'Audit', '--project', 'demo']);
    expect(task.code, task.err.join('\n')).toBe(0);
    const run = newRun('running');
    const upload = async () => {
      const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
      io.bytes.set('ui-audit-pending.md', new TextEncoder().encode('# audit'));
      expect(await main(['artifact', 'add', 'ui-audit-pending.md', '--run', run.id, '--task', 'DEM-1'], io)).toBe(0);
    };
    const none = await vibem(['artifact', 'wait', '--task', 'DEM-1', '--name', 'ui-audit-*', '--timeout', '4']);
    expect(none.code).toBe(1);
    expect(none.err.at(-1)).toBe('vibem: not reached after 4s: no artifact ui-audit-* on task DEM-1 yet');
    const r = await vibem(['artifact', 'wait', '--task', 'DEM-1', '--name', 'UI-AUDIT-*'], { at: 2, change: upload });
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out[0]).toMatch(/^artifact \S{26} other ui-audit-pending\.md$/);
    expect((await vibem(['artifact', 'wait', '--name', 'x'])).code).toBe(2);
  });
});
