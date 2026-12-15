/**
 * VM-2100 (UI bug hunt 2026-12-15, PF2): deleting a pipeline cascaded into `pipeline_runs` and their step logs although
 * the delete dialog and API.md promise "Its history stays". Runs now outlive their pipeline (no foreign key on
 * `pipeline_id`): ended runs and their logs stay readable, waiting or running ones are cancelled with the pipeline.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { removeSystemSelfUpdatePipeline } from '../db/data-migrations.js';
import { JobService } from '../jobs/index.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, type PipelineCaller } from './service.js';
import { memoryDb } from '../../test/db.js';

const NOW = Date.parse('2026-11-23T10:00:00.000Z');
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
let db: MasterDatabase;
let runs: PipelineRunService;
let pipelines: PipelineService;

beforeEach(() => {
  db = memoryDb(NOW);
  const jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  pipelines = new PipelineService({ repos: db.repos, runs: () => runs });
  runs = new PipelineRunService({ repos: db.repos, pipelines, jobs, targets: {}, now: () => NOW });
});
afterEach(() => db.close());

const YAML = `
name: deploy-web
triggers: [{type: manual}]
steps: [{name: s, target: {node: {}}, run: 'true'}]`;

it('an ended run and its step logs stay readable after the pipeline is deleted', () => {
  const p = pipelines.create({ yaml: YAML }, owner);
  const run = runs.manual(p.id, {}, undefined, owner);
  db.repos.pipelineRuns.update(run.id, { status: 'succeeded', ended_at: new Date(NOW).toISOString() });
  db.repos.pipelineRuns.setLog(run.id, 's', 'deployed v1.2.3');

  pipelines.delete(p.id, undefined, owner);

  expect(db.repos.pipelines.get(p.id)).toBeUndefined();
  const detail = runs.detail(run.id, owner);
  expect(detail).toMatchObject({ id: run.id, pipeline_name: 'deploy-web', status: 'succeeded' });
  expect(detail.logs).toEqual({ s: 'deployed v1.2.3' });
  // A rerun needs the pipeline: refused with a clear message, the old run untouched.
  expect(() => runs.rerun(run.id, 's', owner)).toThrow(/removed/);
});

it('a waiting run is cancelled with its pipeline and stays readable', () => {
  const p = pipelines.create({ yaml: YAML }, owner);
  const first = runs.manual(p.id, {}, undefined, owner);
  const second = runs.manual(p.id, {}, undefined, owner);
  expect([first.status, second.status]).toEqual(['queued', 'queued']);

  pipelines.delete(p.id, undefined, owner);

  for (const id of [first.id, second.id]) {
    expect(runs.detail(id, owner)).toMatchObject({ status: 'cancelled', error: 'pipeline deploy-web was deleted' });
  }
  expect(db.repos.jobs.list({}).filter((j) => j.status === 'queued')).toEqual([]);
});

it('a pipeline with the same name made later lists only its own runs', () => {
  const old = pipelines.create({ yaml: YAML }, owner);
  const run = runs.manual(old.id, {}, undefined, owner);
  pipelines.delete(old.id, undefined, owner);
  const again = pipelines.create({ yaml: YAML }, owner);
  expect(runs.list(again.id, undefined, owner)).toEqual([]);
  expect(runs.detail(run.id, owner).pipeline_id).toBe(old.id);
});

it('the self-update data migration still removes its system pipeline with the runs', () => {
  const p = db.repos.pipelines.create({
    project_id: null,
    name: 'self-update',
    description: '',
    enabled: true,
    triggers: [{ type: 'manual' }],
    rules: {},
    vars: {},
    secrets: [],
    steps: [{ name: 'update', target: { self: {} } }],
    rollback_steps: [],
    approval: false,
    runs_may_run: false,
    created_by: 'system',
  } as never);
  const run = runs.manual(p.id, {}, undefined, owner);
  db.repos.pipelineRuns.setLog(run.id, 'update', 'x');
  expect(removeSystemSelfUpdatePipeline(db)).toBe(true);
  expect(db.repos.pipelineRuns.get(run.id)).toBeUndefined();
  expect(db.repos.pipelineRuns.logs(run.id)).toEqual({});
});
