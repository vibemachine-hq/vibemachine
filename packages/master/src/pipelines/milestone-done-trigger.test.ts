/**
 * VM-2702: a `milestone_done` trigger names its milestone by key or title (any case) or id, like the `task` trigger;
 * a name nothing has is refused when the pipeline is saved, as an unknown repo is.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PipelineTrigger } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { JobService } from '../jobs/index.js';
import { MilestoneService } from '../milestones/service.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, type PipelineCaller } from './service.js';
import { PipelineTriggers } from './triggers.js';
import { memoryDb } from '../../test/db.js';

const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
let mdb: MasterDatabase;
let milestones: MilestoneService;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;
let n = 0;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  milestones = new MilestoneService({ db: mdb, events });
  projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  pipelines = new PipelineService({ repos: mdb.repos });
  const jobs = new JobService({ db: mdb, kinds: { only: ['pipeline_run'] } });
  const runs = new PipelineRunService({ repos: mdb.repos, pipelines, jobs, targets: {} });
  triggers = new PipelineTriggers({ repos: mdb.repos, runs });
});
afterEach(() => mdb.close());

const milestone = (key: string, title: string) => mdb.repos.milestones.create({ project_id: projectId, key, title });
const save = (trigger: PipelineTrigger, project: string | null = 'shop') =>
  pipelines.create(
    {
      ...(project ? { project } : {}),
      name: `p${++n}`,
      triggers: [trigger],
      steps: [{ name: 's', target: { node: {} }, run: 'true' }],
    } as never,
    owner,
  );
const on = (ref: string, project: string | null = 'shop') => save({ type: 'milestone_done', milestone: ref }, project);

describe('milestone_done trigger', () => {
  it('starts for the milestone by key or title in any case, or id, on the real event', () => {
    const m7 = milestone('M7', 'Beta ready');
    const m8 = milestone('M8', 'Launch');
    const hits = ['M7', 'm7', 'Beta ready', 'beta READY', m7.id].map((ref) => on(ref).id);
    hits.push(on('beta ready', null).id);
    on('M8');
    const finish = (m: typeof m7) => {
      milestones.check(m, { passed: true }, 'owner');
      const done = mdb.repos.events.list({ order: 'desc', limit: 10 }).find((e) => e.type === 'milestone.done')!;
      return triggers.onEvent(done).map((r) => r.pipeline_id);
    };
    expect(finish(m7).sort()).toEqual(hits.sort());
    expect(finish(m8)).toHaveLength(1);
  });

  it('refuses a milestone that does not exist, for both triggers that name one', () => {
    milestone('M7', 'Beta ready');
    expect(() => on('M99')).toThrow('triggers[0].milestone: the project has no milestone M99 (it has M7)');
    expect(() => save({ type: 'task', to: 'done', milestone: 'M99' })).toThrow('no milestone M99');
    expect(() => on('M99', null)).toThrow('triggers[0].milestone: no project has a milestone M99');
  });

  it('refuses a repo no project has in a pipeline of all projects', () => {
    mdb.repos.repos.create({ project_id: projectId, name: 'web', role: 'code' } as never);
    expect(() => save({ type: 'merge', repo: 'nope' }, null)).toThrow('triggers[0].repo: no project has a repo nope');
    expect(() => save({ type: 'tag', repo: 'nope' } as never, null)).toThrow('no project has a repo nope');
    expect(save({ type: 'merge', repo: 'web' }, null).triggers).toHaveLength(1);
  });

  it('a pipeline whose milestone was deleted can still be changed, but not to another unknown one', () => {
    const m = milestone('M7', 'Beta ready');
    const p = on('M7');
    milestones.delete(m, 'owner');
    expect(pipelines.patch(p.id, { enabled: false, triggers: p.triggers }, undefined, 'shop', owner).enabled).toBe(
      false,
    );
    const other = { triggers: [{ type: 'milestone_done' as const, milestone: 'M8' }] };
    expect(() => pipelines.patch(p.id, other, undefined, 'shop', owner)).toThrow('no milestone M8 (it has none)');
  });
});
