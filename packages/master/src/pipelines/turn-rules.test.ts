/**
 * VM-2263 (SPEC §17.45.4): windows and `concurrency: replace` apply when a run gets its turn, not when it is created. A
 * run that waits for approval or its window stops no running deploy, and a queued run starts only inside the windows.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pipeline, PipelineRun, PipelineRunStatus } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { JobService } from '../jobs/index.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, type PipelineCaller } from './service.js';
import { memoryDb } from '../../test/db.js';

/** Tuesday 2026-12-15, 19:58 in the owner's time zone (UTC): two minutes before the deploy window closes. */
const EVENING = Date.parse('2026-12-15T19:58:00Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };

let db: MasterDatabase;
let clock: number;
let jobs: JobService;
let runs: PipelineRunService;
let pipelines: PipelineService;
/** The deploy steps that run now, by run: `finish(id)` ends one well. */
let deploys: Map<string, () => void>;

beforeEach(() => {
  clock = EVENING;
  db = memoryDb(EVENING);
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  deploys = new Map();
  jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  runs = new PipelineRunService({
    repos: db.repos,
    pipelines,
    jobs,
    now: () => clock,
    timeZone: () => 'UTC',
    approvals: { open: () => undefined, close: () => undefined },
    targets: {
      node: {
        run: (ctx) =>
          new Promise((resolve) => {
            const end = (exit_code: number) => {
              deploys.delete(ctx.run.id);
              resolve({ exit_code });
            };
            deploys.set(ctx.run.id, () => end(0));
            ctx.signal.addEventListener('abort', () => end(137), { once: true });
          }),
      },
    },
  });
  jobs.start();
});
afterEach(async () => {
  for (const finish of [...deploys.values()]) finish();
  await jobs.stop();
  db.close();
});

const add = (rules: string, approval = false, name = 'deploy'): Pipeline =>
  pipelines.create(
    {
      project: 'shop',
      yaml: `name: ${name}\napproval: ${approval}\nrules: ${rules}\nsteps: [{name: deploy, target: {node: {}}, run: ./deploy.sh}]`,
    },
    owner,
  );

/** A merge started a run (what the trigger service calls). */
const merge = (p: Pipeline): PipelineRun =>
  runs.start(pipelines.get(p.id, undefined, owner), {
    trigger: { type: 'merge', event_seq: null, ref: 'main', sha: null, data: {} },
    vars: {},
    from: 0,
    copied: [],
    actor: 'trigger:merge',
    approval: p.approval,
  });

const status = (r: PipelineRun) => db.repos.pipelineRuns.get(r.id)!.status;

/** Lets the job queue work until `r` has the status (or nothing moves any more: the last status is asserted). */
async function until(r: PipelineRun, want: PipelineRunStatus): Promise<PipelineRunStatus> {
  for (let i = 0; i < 200 && status(r) !== want; i++) await new Promise((next) => setImmediate(next));
  return status(r);
}
/** Gives the queue the time it needs for whatever it wants to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((next) => setImmediate(next));
}

const WINDOW = 'windows: [{days: mon-fri, from: "08:00", to: "20:00"}]';

describe('concurrency replace and a run that cannot start yet', () => {
  it('control: a new run inside the window replaces the running one and starts', async () => {
    const p = add(`{concurrency: replace, ${WINDOW}}`);
    const a = merge(p);
    expect(await until(a, 'running')).toBe('running');
    clock += 60_000;
    const b = merge(p);
    expect(await until(b, 'running')).toBe('running');
    expect(status(a)).toBe('cancelled');
  });

  it('a merge after the window closed does not stop the deploy that is still running', async () => {
    const p = add(`{concurrency: replace, ${WINDOW}}`);
    const a = merge(p);
    expect(await until(a, 'running')).toBe('running');
    clock += 3 * 60_000; // 20:01
    const b = merge(p);
    expect(status(b)).toBe('waiting_window'); // until 08:00 tomorrow
    await settle();
    expect(status(a)).toBe('running');
  });

  it('a merge whose run waits for approval does not stop the deploy the owner approved', async () => {
    const p = add('{concurrency: replace}', true);
    const a = merge(p);
    runs.decide(a.id, true, 'owner');
    expect(await until(a, 'running')).toBe('running');
    const b = merge(p);
    expect(status(b)).toBe('waiting_approval');
    await settle();
    expect(status(a)).toBe('running');
  });

  it('the waiting run replaces the running one when it is approved', async () => {
    const p = add('{concurrency: replace}', true);
    const a = merge(p);
    runs.decide(a.id, true, 'owner');
    expect(await until(a, 'running')).toBe('running');
    const b = merge(p);
    const c = merge(p); // the newer card replaces the older one
    expect(status(b)).toBe('cancelled');
    expect(status(a)).toBe('running');
    runs.decide(c.id, true, 'owner');
    expect(await until(c, 'running')).toBe('running');
    expect(db.repos.pipelineRuns.get(a.id)).toMatchObject({
      status: 'cancelled',
      error: `replaced by run ${c.id}`,
    });
  });

  it('a run waiting for approval does not cancel an approved one that waits for its window', async () => {
    const p = add(`{concurrency: replace, ${WINDOW}}`, true);
    clock += 3 * 60_000; // 20:01
    const a = merge(p);
    runs.decide(a.id, true, 'owner');
    const b = merge(p);
    expect([status(a), status(b)]).toEqual(['waiting_window', 'waiting_approval']);
    runs.decide(b.id, true, 'owner');
    expect([status(a), status(b)]).toEqual(['cancelled', 'waiting_window']);
  });

  it('a run that stopped the running one starts, also when the window closes meanwhile', async () => {
    const p = add(`{concurrency: replace, ${WINDOW}}`);
    const a = merge(p);
    expect(await until(a, 'running')).toBe('running');
    const b = merge(p);
    clock += 3 * 60_000;
    expect(await until(b, 'running')).toBe('running');
    expect(status(a)).toBe('cancelled');
  });
});

describe('a queued run and the pipeline windows', () => {
  it('control: the queued run starts when the running one ends inside the window', async () => {
    const p = add(`{concurrency: queue, ${WINDOW}}`);
    const a = merge(p);
    expect(await until(a, 'running')).toBe('running');
    const b = merge(p);
    expect(status(b)).toBe('queued');
    clock += 60_000; // 19:59
    deploys.get(a.id)!();
    expect(await until(b, 'running')).toBe('running');
    expect(status(a)).toBe('succeeded');
  });

  it('does not start after the window closed, but in the next one', async () => {
    const p = add(`{concurrency: queue, ${WINDOW}}`);
    const a = merge(p);
    expect(await until(a, 'running')).toBe('running');
    const b = merge(p);
    clock += 32 * 60_000; // 20:30, half an hour after the window closed
    deploys.get(a.id)!();
    expect(await until(a, 'succeeded')).toBe('succeeded');
    await settle();
    expect(status(b)).toBe('waiting_window');
    clock = Date.parse('2026-12-16T08:00:30Z');
    runs.tickWindows();
    expect(await until(b, 'running')).toBe('running');
  });

  it('window_policy skip: a queued run is skipped after the window closed, an approved one waits', async () => {
    for (const approval of [false, true]) {
      clock = EVENING;
      const p = add(`{concurrency: queue, window_policy: skip, ${WINDOW}}`, approval, `deploy-${approval}`);
      const [a, b] = [merge(p), merge(p)];
      if (approval) for (const r of [a, b]) runs.decide(r.id, true, 'owner');
      expect(await until(a, 'running')).toBe('running');
      expect(status(b)).toBe('queued');
      clock += 32 * 60_000;
      deploys.get(a.id)!();
      expect(await until(b, approval ? 'waiting_window' : 'skipped')).toBe(approval ? 'waiting_window' : 'skipped');
    }
  });

  it('a job that got its slot after the window closed gives the turn back and starts in the next window', async () => {
    const p = add(`{${WINDOW}}`);
    const a = merge(p);
    expect(db.repos.pipelineRuns.get(a.id)!.job_id).not.toBeNull();
    clock += 3 * 60_000; // before the job queue took the job
    expect(await until(a, 'waiting_window')).toBe('waiting_window');
    await settle();
    clock = Date.parse('2026-12-16T08:00:30Z');
    runs.tickWindows();
    expect(await until(a, 'running')).toBe('running');
  });

  it('a run that a restart interrupted goes on outside the window, before an older queued one', async () => {
    const p = add(`{${WINDOW}}`);
    const older = merge(p);
    const a = merge(p);
    // As a restart leaves them: `a` ran and is back in the queue without a job.
    db.repos.jobs.transition(older.job_id!, ['queued'], { status: 'cancelled' });
    db.repos.pipelineRuns.update(older.id, { status: 'waiting_window', job_id: null });
    db.repos.pipelineRuns.update(a.id, { status: 'queued', started_at: new Date(clock).toISOString() });
    clock += 3 * 60_000;
    await runs.recover();
    expect(await until(a, 'running')).toBe('running');
    expect(status(older)).toBe('waiting_window');
  });
});
