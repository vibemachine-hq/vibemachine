/**
 * VM-1800 (bug hunt 2026-12-13, wave 2, pipelines): global pipelines are owner-only (SPEC §17.45.6 "Global pipelines are
 * owner-only"). `PipelineRunService.manual`/`rerun` refuse a non-owner through `mayRun`; `cancel` did not call it:
 * the global controller (kind controller, project null, `pipelines.run` permission) cancels runs of the owner's global
 * pipelines (e.g. a release or a nightly promotion), and a caller of kind `other` is not refused either.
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

it('a caller of kind other cannot cancel; a project controller cancels a run of its project pipeline', () => {
  const projectId = db.repos.projects.create({ slug: 'p', name: 'P' }).id;
  const controller: PipelineCaller = { actor: 'controller:p', project: projectId, kind: 'controller' };
  const p = pipelines.create(
    {
      project: projectId,
      yaml: `
name: deploy
triggers: [{type: manual}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`,
    },
    owner,
  );
  const run = runs.manual(p.id, {}, undefined, owner);
  expect(() => runs.cancel(run.id, { actor: 'webhook', project: projectId, kind: 'other' })).toThrow(/owner/);
  expect(runs.cancel(run.id, controller).status).toBe('cancelled');
});
