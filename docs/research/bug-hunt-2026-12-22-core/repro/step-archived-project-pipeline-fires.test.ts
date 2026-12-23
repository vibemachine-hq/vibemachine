/**
 * VM-2222: the pipelines of an archived project, and of one in the trash, go on: a cron trigger starts a run (a nightly
 * deploy), and a run that waited for its window starts when the window opens. Expected: nothing starts. SPEC §4.1
 * "Archived/done projects start nothing", trash = "hidden, frozen, no runs"; the schedules of such a project are
 * skipped (schedules/service.ts `fire`, SPEC §17.38). Control: an active project fires.
 */
import type { Pipeline } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { JobService } from '../../../../packages/master/src/jobs/index.js';
import { PipelineRunService } from '../../../../packages/master/src/pipelines/executor.js';
import { PipelineService, type PipelineCaller } from '../../../../packages/master/src/pipelines/service.js';
import { PipelineTriggers } from '../../../../packages/master/src/pipelines/triggers.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

// Monday 2026-11-23 10:00 UTC.
const MONDAY_10 = Date.parse('2026-11-23T10:00:00.000Z');
const HOUR = 3_600_000;
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const STEPS = `steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`;

let db: MasterDatabase;
let clock: number;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;

beforeEach(() => {
  clock = MONDAY_10;
  db = memoryDb(MONDAY_10 + 5_000);
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  pipelines = new PipelineService({ repos: db.repos });
  const runs = new PipelineRunService({
    repos: db.repos,
    pipelines,
    jobs: new JobService({ db, kinds: { only: ['pipeline_run'] } }),
    targets: {},
    now: () => clock,
    timeZone: () => 'UTC',
  });
  triggers = new PipelineTriggers({ repos: db.repos, runs, now: () => clock, timeZone: () => 'UTC' });
});
afterEach(() => db.close());

const add = (yaml: string): Pipeline => pipelines.create({ project: 'shop', yaml }, owner);
const statuses = (p: Pipeline) => db.repos.pipelineRuns.list(p.id).map((r) => r.status);
const nightly = () => add(`name: nightly-deploy\ntriggers: [{type: schedule, cron: '0 * * * *'}]\n${STEPS}`);

describe('pipelines of a project that is no longer active', () => {
  it('control: the cron trigger of an active project starts a run', () => {
    const p = nightly();
    clock += HOUR;
    triggers.tick();
    expect(statuses(p)).toEqual(['queued']);
  });

  for (const status of ['archived', 'deleted'] as const) {
    it(`a cron trigger starts no run in a project that is ${status}`, () => {
      const p = nightly();
      db.repos.projects.update(projectId, { status });
      clock += HOUR;
      triggers.tick();
      expect(statuses(p)).toEqual([]);
    });
  }

  it('a run waiting for its window does not start once the project is archived', () => {
    const p = add(
      `name: release\ntriggers: [{type: schedule, cron: '0 11 * * *'}]\n` +
        `rules: {windows: [{days: daily, from: '20:00', to: '22:00'}]}\n${STEPS}`,
    );
    clock += HOUR;
    triggers.tick();
    expect(statuses(p)).toEqual(['waiting_window']);
    db.repos.projects.update(projectId, { status: 'archived' });
    clock = Date.parse('2026-11-23T20:01:00.000Z');
    triggers.tick();
    expect(statuses(p)).not.toEqual(['queued']);
  });
});
