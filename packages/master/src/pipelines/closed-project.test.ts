/**
 * VM-2423 (SPEC §4.1, §17.45.4): the pipelines of a project that is archived, done or in the trash start nothing. Every
 * trigger is skipped, runs that did not start are cancelled, starts by hand are refused; a running deploy goes on.
 */
import { createHmac } from 'node:crypto';
import type { ActivityEvent, Pipeline, PipelineRun, ProjectStatus } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { JobService } from '../jobs/index.js';
import { memoryDb } from '../../test/db.js';
import { PipelineRunService } from './executor.js';
import { PipelineService, type PipelineCaller } from './service.js';
import { PipelineTriggers } from './triggers.js';

/** Monday 2026-11-23 10:00 UTC. */
const MONDAY_10 = Date.parse('2026-11-23T10:00:00.000Z');
const HOUR = 3_600_000;
const owner: PipelineCaller = { actor: 'owner', project: null, kind: 'owner' };
const STEPS = `steps: [{name: deploy, target: {node: {}}, run: './deploy.sh'}]`;
const HOOK_KEY = 'hook-key'; // secret-scan: allow (fake)
const CLOSED = ['archived', 'deleted', 'done'] as const;

let db: MasterDatabase;
let clock: number;
let jobs: JobService;
let runs: PipelineRunService;
let triggers: PipelineTriggers;
let pipelines: PipelineService;
let projectId: string;
/** Runs whose approval card was closed. */
let cardsClosed: string[];
/** The deploy steps that run now, by run: calling one ends it well. */
let deploys: Map<string, () => void>;

beforeEach(() => {
  clock = MONDAY_10;
  cardsClosed = [];
  deploys = new Map();
  db = memoryDb(MONDAY_10 + 5_000);
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  pipelines = new PipelineService({ repos: db.repos });
  jobs = new JobService({ db, kinds: { only: ['pipeline_run'] } });
  runs = new PipelineRunService({
    repos: db.repos,
    pipelines,
    jobs,
    now: () => clock,
    timeZone: () => 'UTC',
    approvals: { open: () => undefined, close: (run) => void cardsClosed.push(run.id) },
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
  triggers = new PipelineTriggers({
    repos: db.repos,
    runs,
    now: () => clock,
    timeZone: () => 'UTC',
    secrets: { get: () => ({ project_ids: [] }), reveal: () => HOOK_KEY },
  });
});
afterEach(async () => {
  for (const finish of [...deploys.values()]) finish();
  await jobs.stop();
  db.close();
});

const add = (yaml: string): Pipeline => pipelines.create({ project: 'shop', yaml: `${yaml}\n${STEPS}` }, owner);
const list = (p: Pipeline) => db.repos.pipelineRuns.list(p.id);
const statuses = (p: Pipeline) => list(p).map((r) => r.status);
const setProject = (status: ProjectStatus) => db.repos.projects.update(projectId, { status });
const hourly = () => add(`name: nightly-deploy\ntriggers: [{type: schedule, cron: '0 * * * *'}]`);
const manual = (p: Pipeline) => runs.manual(p.id, {}, undefined, owner);
const row = (r: PipelineRun) => db.repos.pipelineRuns.get(r.id)!;

// Waits for the job service, and fails when it does not get there: giving up silently after a fixed number of event loop
// turns let a loaded CI runner go on before the deploy had started.
async function until(done: () => boolean): Promise<void> {
  await vi.waitFor(() => expect(done()).toBe(true), { timeout: 10_000, interval: 5 });
}

describe('triggers', () => {
  for (const status of ['active', 'paused'] as const) {
    it(`control: the cron trigger of a project that is ${status} starts a run`, () => {
      const p = hourly();
      setProject(status);
      clock += HOUR;
      triggers.tick();
      expect(statuses(p)).toEqual(['queued']);
    });
  }

  for (const status of CLOSED) {
    it(`a cron trigger starts nothing in a project that is ${status}, nor for the missed time once it is back`, () => {
      const p = hourly();
      setProject(status);
      clock += HOUR;
      triggers.tick();
      expect(statuses(p)).toEqual([]);

      setProject('active');
      clock += HOUR / 2;
      triggers.tick();
      expect(statuses(p)).toEqual([]);
      clock += HOUR / 2;
      triggers.tick();
      expect(statuses(p)).toEqual(['queued']);
    });
  }

  it('an event starts nothing', () => {
    const p = add('name: on-tag\ntriggers: [{type: tag}]');
    const tagged = (seq: number) =>
      ({
        seq,
        type: 'repo.tagged',
        actor: 'git',
        project_id: projectId,
        summary: 'tag',
        data: { tag: `v${seq}`, sha: 'abc' },
      }) as unknown as ActivityEvent;
    setProject('archived');
    expect(triggers.onEvent(tagged(1))).toEqual([]);
    setProject('active');
    expect(triggers.onEvent(tagged(2))).toHaveLength(1);
    expect(statuses(p)).toEqual(['queued']);
  });

  it('a signed webhook starts nothing and says why', async () => {
    const p = add('name: hook\ntriggers: [{type: webhook, secret: HOOK}]');
    const signature = `sha256=${createHmac('sha256', HOOK_KEY).update('{}').digest('hex')}`;
    setProject('archived');
    expect(await triggers.webhook(p.id, '{}', { signature, delivery: 'd1' })).toEqual({
      status: 200,
      body: { outcome: 'project_closed' },
    });
    expect(statuses(p)).toEqual([]);
  });
});

describe('runs that did not start', () => {
  for (const status of CLOSED) {
    it(`a run that waits for its window is cancelled when the project is ${status}`, () => {
      const p = add(`name: release\nrules: {windows: [{days: daily, from: '20:00', to: '22:00'}]}`);
      const run = manual(p);
      expect(run.status).toBe('waiting_window');
      setProject(status);
      triggers.tick();
      expect(row(run)).toMatchObject({
        status: 'cancelled',
        error: status === 'deleted' ? 'project shop is in the trash' : `project shop is ${status}`,
      });
      clock = Date.parse('2026-11-23T20:01:00.000Z');
      triggers.tick();
      expect(statuses(p)).toEqual(['cancelled']);
    });
  }

  it('a run that waits for approval is cancelled and its card closed', () => {
    const p = add(`name: release\napproval: true\ntriggers: [{type: schedule, cron: '0 * * * *'}]`);
    clock += HOUR;
    triggers.tick();
    expect(statuses(p)).toEqual(['waiting_approval']);
    setProject('done');
    triggers.tick();
    expect(statuses(p)).toEqual(['cancelled']);
    expect(cardsClosed).toEqual([list(p)[0]!.id]);
  });

  it('a queued run whose job comes up before the next tick does not start', async () => {
    const run = manual(add('name: release'));
    expect(run.status).toBe('queued');
    setProject('archived');
    jobs.start();
    await until(() => row(run).status !== 'queued');
    expect(row(run)).toMatchObject({ status: 'cancelled', started_at: null });
    expect(deploys.size).toBe(0);
  });

  it('a running deploy goes on to its end, the one behind it does not start', async () => {
    const p = add('name: release');
    jobs.start();
    const first = manual(p);
    await until(() => deploys.has(first.id));
    const second = manual(p);
    setProject('archived');
    triggers.tick();
    expect([row(first).status, row(second).status]).toEqual(['running', 'cancelled']);
    deploys.get(first.id)!();
    await until(() => row(first).status !== 'running');
    expect([row(first).status, row(second).status]).toEqual(['succeeded', 'cancelled']);
  });
});

it('a manual run and a rerun are refused with 409', () => {
  const p = add('name: release');
  const old = manual(p);
  runs.cancel(old.id, owner);
  setProject('archived');
  const refused = expect.objectContaining({ statusCode: 409, message: expect.stringContaining('shop is archived') });
  expect(() => manual(p)).toThrow(refused);
  expect(() => runs.rerun(old.id, undefined, owner)).toThrow(refused);
  expect(statuses(p)).toEqual(['cancelled']);
});
