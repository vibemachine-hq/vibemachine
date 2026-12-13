/**
 * Bug hunt 2026-12-13 (wave 2, pipelines): global pipelines are owner-only (SPEC §17.45.6 "Global pipelines are
 * owner-only"). `PipelineRunService.manual`/`rerun` refuse a non-owner through `mayRun`, but `cancel` never calls it:
 * the global controller (kind controller, project null, `pipelines.run` permission) cancels runs of the owner's global
 * pipelines (e.g. a release or a nightly promotion), and a caller of kind `other` is not refused either.
 */
import type { Pipeline } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const NOW = Date.parse('2026-11-23T10:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const globalController: PipelineCaller = { actor: 'controller:global', project: null, kind: 'controller' };
let db: MasterDatabase;
let runs: PipelineRunService;
let pipelines: PipelineService;

beforeEach(() => {
  db = memoryDb(NOW);
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos });
  runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
});
afterEach(() => db.close());

it('the global controller can neither start nor cancel a run of a global pipeline', () => {
  const p: Pipeline = pipelines.create(
    {
      yaml: `
name: release
triggers: [{type: manual}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    owner,
  );
  expect(p.project_id).toBeNull();
  // Starting is refused (mayRun) ...
  expect(() => runs.manual(p.id, {}, undefined, globalController)).toThrow(/owner/);
  const run = runs.manual(p.id, {}, undefined, owner);
  expect(run.status).toBe('queued');
  // ... so cancelling the owner's run must be too.
  let status: number | undefined;
  try {
    runs.cancel(run.id, globalController);
  } catch (err) {
    status = (err as { statusCode?: number }).statusCode;
  }
  expect({ status, run: db.repos.pipelineRuns.get(run.id)?.status }).toEqual({ status: 403, run: 'queued' });
});
