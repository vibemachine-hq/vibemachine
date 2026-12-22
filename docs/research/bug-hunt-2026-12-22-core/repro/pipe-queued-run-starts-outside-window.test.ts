/**
 * VM-2222: a pipeline run that a trigger queued inside the window but behind another run (`concurrency: queue`, the
 * default) starts when that one ends, whatever the time is: `dispatch` never looks at the windows again. A deploy
 * allowed until 20:00 starts at 20:30 (or in the night, after a long run).
 * Expected: SPEC §17.45.4 "Windows … in the owner's timezone; a trigger outside them waits for the next window
 * (`window_policy: wait`, default)": deploys start only inside the windows.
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
});
