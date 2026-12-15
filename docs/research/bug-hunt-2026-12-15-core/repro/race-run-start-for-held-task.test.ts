// VM-1993 (race-): a run started for a task (`POST /projects/:id/runs {task}`: a controller's or the owner's start, the
// chat-card retry, the OOM retry) is created without asking whether another active run holds the task. The new run
// lists the task in its task_ids, so its `vibem next` answers the task as its own and its `vibem task start` is
// accepted (the idempotent start of VM-1606) while the other run works on it. Expected (DECISIONS 2026-12-14
// "Exclusive task claims": "a task one active run holds is refused to the others"; SPEC §17.35 claims): the start is
// refused 409 `taken_by_run` naming the holder, or at least the new run never gets the held task as its own.
import { randomBytes } from 'node:crypto';
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { HttpError } from '../../../../packages/master/src/errors.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { TaskService } from '../../../../packages/master/src/tasks/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let svc: RunService;
let tasks: TaskService;
let project: Project;
const connected = new Set<string>();

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'claude-main', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'o');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  svc = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list().filter((n) => connected.has(n.id)),
  });
  tasks = new TaskService({ db: mdb, events });
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, {
    status: 'ready',
    resources: { allocatable: { memory_mb: 8192 } },
    last_heartbeat: { at: new Date().toISOString(), cpus: 4, load: [0, 0, 0], ram: { total_mb: 8192, free_mb: 7000 } },
  } as never);
  connected.add(n.id);
});
afterEach(() => mdb.close());

const as = (r: Run) => ({ kind: 'run' as const, actor: `run:${r.id}`, runId: r.id, mode: r.mode });

it('a run started for a task another active run is working on is refused, or never gets it as its own', async () => {
  const t = mdb.repos.tasks.create({ project_id: project.id, title: 'Being built by E', status: 'ready' } as never);
  const e = await svc.start(project, { mode: 'dev' }, 'owner');
  mdb.repos.runs.update(e.id, { status: 'running' } as never);
  tasks.act(mdb.repos.tasks.get(t.id)!, 'start', as(mdb.repos.runs.get(e.id)!));
  expect(mdb.repos.tasks.get(t.id)!.status).toBe('in_progress');

  // A controller starts a run for the same task (it read an old board).
  let refused: HttpError | null = null;
  let r: Run | null = null;
  try {
    r = await svc.start(project, { mode: 'dev', task: t.id }, 'controller:01M9VKHW5HP4WSXXCM5K9PGC2W');
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    refused = err;
  }
  if (refused) {
    expect(refused.code).toBe('taken_by_run');
    return;
  }
  // Not refused: then the new run must not work on it — but its next answers the task and its start is accepted.
  mdb.repos.runs.update(r!.id, { status: 'running' } as never);
  const own = tasks.next(project.id, 'dev', { runId: r!.id }).task?.id ?? null;
  let startedByR = true;
  try {
    tasks.act(mdb.repos.tasks.get(t.id)!, 'start', as(mdb.repos.runs.get(r!.id)!));
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    startedByR = false;
  }
  expect({ own, startedByR }).toEqual({ own: null, startedByR: false });
});
