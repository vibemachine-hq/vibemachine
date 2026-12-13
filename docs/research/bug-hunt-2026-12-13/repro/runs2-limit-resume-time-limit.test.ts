// VM-1721 bug hunt, wave 2 (runs2): the resume of a work run kept on a usage limit (VM-1677) sends the node the
// mode's *current* config `max_run_minutes`, not the run's limit: the owner's live time-limit change
// (`control.max_run_minutes`, `POST /runs/:id/control {action: time_limit}`) and the limit fixed at start
// (`stamps.max_run_minutes`, VM-171) are dropped. The node then times the resumed session out at the config value
// while the master's deadline (`runDeadline`/`too_late_in_run`, the run page) still uses the owner's value.
import type { NodeRunStartMessage, Project, Run } from '../../../../packages/shared/src/index.js';
import { Redactor } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { NodeRunDispatcher } from '../../../../packages/master/src/runs/dispatch.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { runDeadline } from '../../../../packages/master/src/tasks/deadline.js';

let mdb: MasterDatabase;
let project: Project;
let sent: NodeRunStartMessage['run'][];
let dispatcher: NodeRunDispatcher;
let runs: RunService;
let nodeId: string;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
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
  sent = [];
  runs = new RunService({ db: mdb, repos: mdb.repos, events });
  dispatcher = new NodeRunDispatcher({
    repos: mdb.repos,
    nodes: {
      startRun: (_node, run) => {
        sent.push(run);
        return Promise.resolve();
      },
      stopRun: () => Promise.resolve(true),
    },
    runs,
    tokens,
    events,
    redactor: new Redactor(),
  });
  runs.setDispatcher(dispatcher);
});
afterEach(() => mdb.close());

it("a resumed kept session keeps the run's time limit (owner's live change, else the limit at start)", async () => {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'medium',
    node_id: nodeId,
  } as never) as Run;
  await dispatcher.start(run);
  expect(sent[0]!.max_run_minutes).toBe(120);
  // Running; the owner raised its limit to 240 min on the run page (time_limit control).
  mdb.repos.runs.update(run.id, {
    status: 'running',
    started_at: '2026-12-12T10:00:00.000Z',
    session_ref: 'S1',
    stamps: { max_run_minutes: 120 },
    control: { paused_at: null, max_run_minutes: 240, cpus: null, memory_mb: null },
  } as never);
  // Limited after working, the node keeps the session (VM-1677).
  dispatcher.onExit(nodeId, {
    type: 'run.exit',
    run_id: run.id,
    outcome: 'limited',
    reason: 'usage limit reached (five_hour)',
    exit_code: 1,
    oom: false,
    killed: false,
    at: '2026-12-12T11:00:00.000Z',
    session_kept: true,
  } as never);
  expect(mdb.repos.runs.get(run.id)!.status).toBe('idle');
  await runs.resumeLimited(mdb.repos.runs.get(run.id)! as Run, 'The usage limit reset; continue.', 'system');
  const deadline = runDeadline(mdb.repos, project, mdb.repos.runs.get(run.id)! as Run)!;
  expect(deadline.limit_minutes).toBe(240);
  // BUG: the node gets 120 (the config), so it stops the session at 120 min while the master says 240.
  expect(sent.at(-1)!.max_run_minutes).toBe(240);
});
