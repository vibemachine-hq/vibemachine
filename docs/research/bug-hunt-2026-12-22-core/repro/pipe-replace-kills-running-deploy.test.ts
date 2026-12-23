/**
 * VM-2222: with `concurrency: replace` a trigger cancels the running run when the new run is created, also when the new
 * one cannot start: it waits for its window (until the next morning) or for the owner's approval (which may be
 * refused). The running deploy is stopped in the middle of its step, without rollback, and nothing takes its place.
 * Expected: SPEC §17.45.4 "`replace` (a new trigger cancels the waiting and the running run, then starts)": what does not
 * start replaces nothing; "**Approval**: when on, a run first opens one approval inbox card … approved → it runs".
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pipeline, PipelineRun, PipelineRunStatus } from '@vibem/shared';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

const add = (rules: string, approval = false): Pipeline =>
  pipelines.create(
    {
      project: 'shop',
      yaml: `name: deploy\napproval: ${approval}\nrules: ${rules}\nsteps: [{name: deploy, target: {node: {}}, run: ./deploy.sh}]`,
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
});
