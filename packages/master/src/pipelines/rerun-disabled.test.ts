/**
 * VM-1802 (bug hunt 2026-12-13, wave 2, pipelines): a disabled pipeline starts no run (SPEC §17.45.7: "`enabled: false` (no
 * trigger fires, no manual run)"; `manual` answers 409). `PipelineRunService.rerun` did not check `enabled`, so the
 * owner disabling a deploy pipeline did not stop a controller (or a run with runs_may_run) from starting it again by
 * rerunning one of its old runs.
 */
import type { Pipeline } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { JobService } from '../jobs/index.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, type PipelineCaller } from './service.js';
import { memoryDb } from '../../test/db.js';

const NOW = Date.parse('2026-11-23T10:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
let db: MasterDatabase;
let runs: PipelineRunService;
let pipelines: PipelineService;
let projectId: string;

beforeEach(() => {
  db = memoryDb(NOW);
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
});
afterEach(() => db.close());

it('a rerun of a disabled pipeline is refused like a manual run', () => {
  const controller: PipelineCaller = { actor: 'controller:shop', project: projectId, kind: 'controller' };
  const p: Pipeline = pipelines.create(
    {
      project: 'shop',
      yaml: `
name: deploy
triggers: [{type: manual}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    owner,
  );
  const first = runs.manual(p.id, {}, undefined, owner);
  // The old run ended (failed); the owner then disables the pipeline.
  db.repos.pipelineRuns.update(first.id, { status: 'failed', ended_at: new Date(NOW).toISOString() });
  db.repos.pipelines.update(p.id, { enabled: false } as never);
  expect(db.repos.pipelines.get(p.id)!.enabled).toBe(false);
  expect(() => runs.manual(p.id, {}, undefined, controller)).toThrow(/disabled/);

  let status: number | undefined;
  try {
    runs.rerun(first.id, undefined, controller);
  } catch (err) {
    status = (err as { statusCode?: number }).statusCode;
  }
  expect({ status, runs: db.repos.pipelineRuns.list(p.id).length }).toEqual({ status: 409, runs: 1 });
});

it.each([
  ["{type: tag, pattern: 'v*'}", 403],
  ["{type: manual}, {type: tag, pattern: 'v*'}", 'started'],
])('a run reruns what it may start by hand (VM-2344): triggers %s', (triggers, expected) => {
  const run: PipelineCaller = { actor: 'run:01TESTRUN', project: projectId, kind: 'run' };
  const controller: PipelineCaller = { actor: 'controller:shop', project: projectId, kind: 'controller' };
  const yaml = `
name: deploy
runs_may_run: true
triggers: [${triggers}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`;
  const p: Pipeline = pipelines.create({ project: 'shop', yaml }, owner);
  const first = runs.manual(p.id, {}, undefined, owner);
  const end = (id: string) =>
    db.repos.pipelineRuns.update(id, { status: 'failed', ended_at: new Date(NOW).toISOString() });
  end(first.id);
  const tried = (start: () => { id: string }) => {
    try {
      end(start().id);
      return 'started';
    } catch (err) {
      return (err as { statusCode?: number }).statusCode;
    }
  };
  const before = db.repos.pipelineRuns.list(p.id).length;
  expect(tried(() => runs.manual(p.id, {}, undefined, run))).toBe(expected);
  expect(tried(() => runs.rerun(first.id, undefined, run))).toBe(expected);
  expect(db.repos.pipelineRuns.list(p.id)).toHaveLength(before + (expected === 'started' ? 2 : 0));
  // Controllers start any, and a run may still cancel one.
  expect(tried(() => runs.rerun(first.id, undefined, controller))).toBe('started');
  const waiting = runs.rerun(first.id, undefined, controller);
  expect(runs.cancel(waiting.id, run).status).toBe('cancelled');
});
