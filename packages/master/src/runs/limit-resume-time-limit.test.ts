// The resume of a work run kept on a usage limit (VM-1677) sends the node the run's time limit by the runDeadline rule
// (VM-1804, found by bug hunt VM-1721): the owner's live change (`control.max_run_minutes`, `POST /runs/:id/control
// {action: time_limit}`), else the limit fixed at start (`stamps.max_run_minutes`, VM-171) — never today's config, so
// the node and the master's deadline (`too_late_in_run`, the run page) agree.
import type { NodeRunStartMessage, Project, Run } from '@vibem/shared';
import { Redactor } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { runDeadline } from '../tasks/deadline.js';
import { NodeRunDispatcher } from './dispatch.js';
import { RunService } from './service.js';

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

/** A dev run started, running with `stamps`/`control`, then kept on a usage limit and resumed; returns it. */
async function keptAndResumed(set: { stamps: object; control?: object }): Promise<Run> {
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
  mdb.repos.runs.update(run.id, {
    status: 'running',
    started_at: '2026-12-12T10:00:00.000Z',
    session_ref: 'S1',
    ...set,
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
  return mdb.repos.runs.get(run.id)! as Run;
}

it("a resumed kept session keeps the owner's live time limit", async () => {
  const run = await keptAndResumed({
    stamps: { max_run_minutes: 120 },
    control: { paused_at: null, max_run_minutes: 240, cpus: null, memory_mb: null },
  });
  expect(runDeadline(mdb.repos, project, run)!.limit_minutes).toBe(240);
  expect(sent.at(-1)).toMatchObject({ resume_session: 'S1', max_run_minutes: 240, warn_before_minutes: 15 });
});

it('without an owner change it keeps the limit fixed at start, not the config', async () => {
  const run = await keptAndResumed({ stamps: { max_run_minutes: 40 } });
  expect(runDeadline(mdb.repos, project, run)!.limit_minutes).toBe(40);
  expect(sent.at(-1)).toMatchObject({ resume_session: 'S1', max_run_minutes: 40, warn_before_minutes: 10 });
});
