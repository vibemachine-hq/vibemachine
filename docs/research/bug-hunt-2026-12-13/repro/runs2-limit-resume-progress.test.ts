// VM-1721 bug hunt, wave 2 (runs2): a work run kept on a usage limit and resumed (VM-1677) gets a new `started_at`
// from the resumed segment's `run.status` (dispatch.ts onStatus), so the stall monitor (SPEC §6.4, task 49) only counts
// what the run did *after* the resume: a test run that verified its tasks before the limit and only wrote its summary
// after it ends with `progress: false` and counts towards a project stall.
import type { Project, Run } from '../../../../packages/shared/src/index.js';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { StallMonitor } from '../../../../packages/master/src/runs/stall.js';

let mdb: MasterDatabase;
let events: EventBus;
let project: Project;
let dispatcher: NodeRunDispatcher;
let runs: RunService;
let nodeId: string;

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const tokens = new TokenService({ repos: mdb.repos });
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  mdb.repos.repos.create({
    provider_access: true,
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: 'http://git/a.git',
  } as never);
  nodeId = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
  runs = new RunService({ db: mdb, repos: mdb.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
    runs,
    tokens,
    events,
    redactor: new Redactor(),
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

it('a resumed kept run keeps the progress it made before its usage limit', async () => {
  const before = new Date(Date.now() - 3600_000).toISOString();
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Check' } as never);
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    task_ids: [task.id],
  } as never) as Run;
  mdb.repos.runs.update(run.id, { status: 'running', started_at: before, session_ref: 'S1' } as never);
  // Before the limit the run verified its task (its own task event = progress).
  events.publish({
    type: 'task.verified',
    actor: `run:${run.id}`,
    project_id: project.id,
    task_id: task.id,
    summary: 'verified',
    data: {},
  } as never);
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: run.id,
    outcome: 'limited',
    reason: 'usage limit reached (five_hour)',
    exit_code: 1,
    oom: false,
    killed: false,
    at: new Date().toISOString(),
    session_kept: true,
  } as never);
  await runs.resumeLimited(mdb.repos.runs.get(run.id)! as Run, 'The usage limit reset; continue.', 'system');
  // The resumed segment starts later (after the reset).
  dispatcher.onStatus(nodeId, {
    type: 'run.status',
    run_id: run.id,
    status: 'running',
    at: new Date(Date.now() + 3600_000).toISOString(),
    image: 'vibemachine-run:dev',
  } as never);
  const ended = runs.end(mdb.repos.runs.get(run.id)! as Run, 'succeeded', 'done', `node:${nodeId}`);
  const stall = new StallMonitor({ repos: mdb.repos });
  // BUG: started_at moved to the resume, so the verify before the limit is not seen: progress false.
  expect(stall.recordProgress(ended)).toBe(true);
});
