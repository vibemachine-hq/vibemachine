// VM-1993: a kept run's resume (VM-1677) rewrites `started_at` and publishes `run.started` again (dispatch.ts onStatus):
// in direct mode every limit wait restarts the dev phase's cycle.max_hours clock (`devPhaseStart`), and a resumed test
// session ends the very pass it is testing (`cycleRunEvent` → `testPassEnded`) and opens another.
// Expected: SPEC §6.2 "the phase (from its first dev run's start …) is younger than cycle.max_hours"; tasks/cycles.ts:
// "the pass ends with the project's last active test session".
import type { Project, Run } from '@vibem/shared';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { closedDevPhase } from '../../../../packages/master/src/tasks/review-gate.js';
import { cycleRunEvent } from '../../../../packages/master/src/tasks/cycles.js';

const HOUR = 3_600_000;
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
  project = mdb.repos.projects.create({
    slug: 'alpha',
    name: 'Alpha',
    config_overrides: { workflow: { mode: 'direct' }, cycle: { max_hours: 4 } },
  } as never) as Project;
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
  // The work cycle bookkeeping as app.ts wires it.
  events.subscribe((e) => {
    if (e.type !== 'run.ended' && e.type !== 'run.started') return;
    cycleRunEvent(mdb.repos, e.type, (e.data as { run?: Run } | undefined)?.run, Date.now());
  });
});
afterEach(() => mdb.close());

/** A running work run started `agoMs` ago that hits a usage limit now and is kept, then resumes `resumeInMs` later. */
async function keepAndResume(mode: Run['mode'], agoMs: number, taskIds: string[]): Promise<Run> {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
    task_ids: taskIds,
  } as never) as Run;
  mdb.repos.runs.update(run.id, { status: 'starting' } as never);
  dispatcher.onStatus(nodeId, {
    type: 'run.status',
    run_id: run.id,
    status: 'running',
    at: new Date(Date.now() - agoMs).toISOString(),
    image: 'vibemachine-run:dev',
  } as never);
  mdb.repos.runs.update(run.id, { session_ref: 'S1' } as never);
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
  expect(mdb.repos.runs.get(run.id)!.status).toBe('idle');
  await runs.resumeLimited(mdb.repos.runs.get(run.id)! as Run, 'The usage limit reset; continue.', 'system');
  dispatcher.onStatus(nodeId, {
    type: 'run.status',
    run_id: run.id,
    status: 'running',
    at: new Date().toISOString(),
    image: 'vibemachine-run:dev',
  } as never);
  return mdb.repos.runs.get(run.id)! as Run;
}

it('direct mode: a dev phase begun 5 h ago is over max_hours 4 even when its run waited for a limit reset', async () => {
  const done = mdb.repos.tasks.create({ project_id: project.id, title: 'handed in', status: 'review' } as never);
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'working', status: 'in_progress' } as never);
  await keepAndResume('dev', 5 * HOUR, [task.id]);
  expect(done.status).toBe('review');
  // The dev phase began 5 h ago with this run; cycle.max_hours is 4 and a task waits in review.
  const closed = closedDevPhase(mdb.repos, project, Date.now());
  expect(closed, 'the dev phase clock restarted at the resume').not.toBeNull();
});

it('a resumed test session keeps the pass it is testing', async () => {
  const review = mdb.repos.tasks.create({ project_id: project.id, title: 'to verify', status: 'review' } as never);
  // The dev task joined cycle 1 when a dev run started it; it is in review now.
  const cycle = mdb.repos.cycles.open(project.id, 0);
  mdb.repos.tasks.update(review.id, { cycle_seq: cycle.seq } as never);
  await keepAndResume('test', HOUR, []);
  const cycles = mdb.repos.cycles.list(project.id, ['testing', 'done', 'full', 'filling']);
  // One pass, still testing cycle 1: the session that resumed never ended.
  expect(
    cycles.map((c) => `${c.seq}:${c.state}`).sort(),
    'the resumed session ended its own pass and started another',
  ).toEqual([`${cycle.seq}:testing`]);
});
