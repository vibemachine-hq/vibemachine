/**
 * VM-2020 (found by VM-1993): the pipeline `task` trigger's `milestone` filter is accepted (schema, SPEC) but never checked by
 * triggerMatches, so `{type: task, to: done, milestone: M2}` starts the pipeline for a task of any milestone.
 * Expected: SPEC §17.45.3 "`task {to: verified|done, labels?, type?, milestone?}` — a task reaches the status"
 * (milestone narrows it like labels and type do).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { JobService } from '../jobs/index.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, triggerMatches, type PipelineCaller } from './service.js';
import { PipelineTriggers } from './triggers.js';
import { TaskService, type TaskActor } from '../tasks/service.js';
import { memoryDb } from '../../test/db.js';

const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const who: TaskActor = { kind: 'owner', actor: 'owner' };
let mdb: MasterDatabase;
let tasks: TaskService;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  tasks = new TaskService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  pipelines = new PipelineService({ repos: mdb.repos });
  const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
  const runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {} });
  triggers = new PipelineTriggers({ repos: mdb.repos, runs });
});
afterEach(() => mdb.close());

/** Moves a task of `milestoneId` to done and hands the events to the pipelines' consumer; runs started. */
function finish(milestoneId: string | null): number {
  const after = mdb.repos.events.list({ order: 'desc', limit: 1 })[0]?.seq ?? 0;
  const t = tasks.create(projectId, { title: 'Work', milestone: milestoneId ?? undefined } as never, who);
  mdb.repos.tasks.update(t.id, { status: 'verified', milestone_id: milestoneId } as never);
  tasks.act(mdb.repos.tasks.get(t.id)!, 'done', who);
  let started = 0;
  for (const e of mdb.repos.events.list({ after_seq: after, order: 'asc', limit: 100 })) {
    started += triggers.onEvent(e).length;
  }
  return started;
}

describe('VM-2020 task trigger with a milestone', () => {
  it('starts only for tasks of the named milestone', () => {
    const m1 = mdb.repos.milestones.create({ project_id: projectId, key: 'M1', title: 'Beta', order: 1 } as never);
    const m2 = mdb.repos.milestones.create({ project_id: projectId, key: 'M2', title: 'Launch', order: 2 } as never);
    pipelines.create(
      {
        project: 'shop',
        yaml: `
name: launch-deploy
triggers: [{type: task, to: done, milestone: M2}]
steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`,
      },
      owner,
    );
    const result = { m1: finish(m1.id), none: finish(null), m2: finish(m2.id) };
    expect(result).toEqual({ m1: 0, none: 0, m2: 1 });
  });

  it('the dry-run reports the milestone filter', async () => {
    const m1 = mdb.repos.milestones.create({ project_id: projectId, key: 'M1', title: 'Beta', order: 1 } as never);
    const m2 = mdb.repos.milestones.create({ project_id: projectId, key: 'M2', title: 'Launch', order: 2 } as never);
    const p = pipelines.create(
      {
        project: 'shop',
        enabled: false,
        yaml: `
name: launch-deploy
triggers: [{type: task, to: done, milestone: M2}]
steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`,
      } as never,
      owner,
    );
    const doneEvent = (milestoneId: string) => {
      finish(milestoneId);
      return mdb.repos.events
        .list({ order: 'desc', limit: 50 })
        .find((e) => (e.data as { to?: string } | null)?.to === 'done')!.seq;
    };
    const other = await pipelines.test(p.id, { event: doneEvent(m1.id) }, 'shop', owner);
    const own = await pipelines.test(p.id, { event: doneEvent(m2.id) }, 'shop', owner);
    expect([other.trigger.matches, own.trigger.matches]).toEqual([false, true]);
  });

  it('names the milestone by key (any case), title or id', () => {
    const m = mdb.repos.milestones.create({ project_id: projectId, key: 'M7', title: 'Launch', order: 1 } as never);
    const make = (name: string, ref: string) =>
      pipelines.create(
        {
          project: 'shop',
          yaml: `
name: ${name}
triggers: [{type: task, to: done, milestone: '${ref}'}]
steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`,
        },
        owner,
      );
    make('by-key', 'm7');
    make('by-title', 'Launch');
    make('by-id', m.id);
    expect(finish(m.id)).toBe(3);
    expect(finish(null)).toBe(0);
  });
});
describe('VM-2020 triggerMatches milestone', () => {
  it('compares with the task milestone_id through the lookup', () => {
    const t = { type: 'task', to: 'done', milestone: 'M2' } as const;
    const ctx = (milestone_id: string | null) =>
      ({ type: 'task.done', actor: 'owner', data: { to: 'done', task: { milestone_id } } }) as never;
    const milestone = (id: string) => (id === 'mid' ? { id, key: 'M2', title: 'Launch' } : undefined);
    expect(triggerMatches(t as never, ctx('mid'), { milestone })).toBe(true);
    expect(triggerMatches(t as never, ctx('other'), { milestone })).toBe(false);
    expect(triggerMatches(t as never, ctx(null), { milestone })).toBe(false);
    expect(triggerMatches({ type: 'task', to: 'done' } as never, ctx(null))).toBe(true);
  });
});
