// VM-2243: a review task whose dependency or subtask waits for the owner (an owner check: `waiting`; an owner approval:
// `verified`) can be taken by no test run, so it is no test work: it holds no direct-mode dev phase closed, takes no
// place in the review queue and is left over by a pause after cycle (SPEC §6.2, VM-2037, VM-2126).
import { randomBytes } from 'node:crypto';
import type { PausePoint, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../accounts/index.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/bus.js';
import { FakeGitProvider } from '../git/index.js';
import { selectMode } from '../runs/mode.js';
import { RunService } from '../runs/service.js';
import { Scheduler } from '../scheduler/service.js';
import { SecretVault } from '../secrets/vault.js';
import { TaskService, type TaskActor } from './index.js';
import { cycleFullReason, reviewQueueFull, waitsForDevWork } from './review-gate.js';
import { memoryDb } from '../../test/db.js';

const HOUR = 3_600_000;
const owner: TaskActor = { kind: 'owner', actor: 'owner' };
let mdb: MasterDatabase;
let runs: RunService;
let tasks: TaskService;
let now: number;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const n = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status: 'ready', capacity: { ...n.capacity, max_runs: 5 } } as never);
  now = Date.now();
  tasks = new TaskService({ db: mdb, events });
  runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
    selectMode: (p: Project, config: Parameters<typeof selectMode>[2]) =>
      selectMode({ repos: mdb.repos, tasks }, p.id, config, null, now),
  });
});
afterEach(() => mdb.close());

/** A in review (its test needs the owner), B in review on top of it (task 532: started while A was in review). */
type How = 'owner check' | 'owner approval' | 'ready task (VM-2037)';
function chain(p: Project, how: How): { a: Task; b: Task } {
  const a = mdb.repos.tasks.create({
    project_id: p.id,
    title: 'A: driver',
    status: 'review',
    owner_review: how === 'owner approval',
  } as never) as Task;
  const b = mdb.repos.tasks.create({
    project_id: p.id,
    title: 'B: feature on the driver',
    status: 'review',
    depends_on: [a.id],
  } as never) as Task;
  // What a test run does with A: verify → `verified` + approval item, or wait-owner → `waiting` + owner check.
  if (how === 'owner approval') tasks.act(a, 'verify', owner, 'tested');
  else if (how === 'ready task (VM-2037)') tasks.act(a, 'reject', owner, 'broken');
  else
    tasks.waitOwner(
      a,
      {
        steps: 'plug the board in',
        verified_in: 'none',
        reason: 'needs the board',
        left_for_owner: 'the board',
      } as never,
      owner,
    );
  return { a: mdb.repos.tasks.get(a.id)!, b };
}

const project = (config_overrides: object) =>
  mdb.repos.projects.create({ slug: 'shop', name: 'Shop', config_overrides } as never) as Project;

const scheduler = () =>
  new Scheduler({
    repos: mdb.repos,
    runs,
    selectMode: (pr, config) => selectMode({ repos: mdb.repos, tasks }, pr.id, config, null, now),
    cycleFull: (pr) => cycleFullReason(mdb.repos, pr, now),
    now: () => now,
  });

const EACH: How[] = ['owner check', 'owner approval', 'ready task (VM-2037)'];
const STATUS: Record<How, Task['status']> = {
  'owner check': 'waiting',
  'owner approval': 'verified',
  'ready task (VM-2037)': 'ready',
};

describe.each(EACH)('a review task behind an %s', (how) => {
  it('holds no closed dev phase: direct mode past cycle.max_hours still starts the ready dev work', async () => {
    const p = project({ workflow: { mode: 'direct' }, cycle: { max_hours: 1 } });
    const { a, b } = chain(p, how);
    expect(a.status).toBe(STATUS[how]);
    // Other ready dev work, unrelated to A and B.
    const c = mdb.repos.tasks.create({ project_id: p.id, title: 'C: unrelated work', status: 'ready' } as never);
    // The dev phase began 2 h ago; its run ended without handing a task in (failed, blocked, released …).
    const dev = await runs.start(p, { mode: 'dev' }, 'owner');
    mdb.repos.runs.update(dev.id, { status: 'running', started_at: new Date(now - 2 * HOUR).toISOString() });
    runs.end(mdb.repos.runs.get(dev.id)!, 'failed', 'time limit', 'test');

    // No test run can take B: the test selection skips it because of A.
    expect(tasks.next(p.id, 'test', { explain: true }).skipped).toEqual([
      { key: b.key, reason: expect.stringContaining(`${b.key} waits for ${a.key} (${a.status})`) },
    ]);
    expect([a.id, c.id]).toContain(tasks.next(p.id, 'dev').task?.id);

    const s = scheduler();
    const first = await s.tick();
    now += 24 * HOUR;
    const later = await s.tick();
    const started = [...first.started, ...later.started].map((r) => r.mode);
    expect({ started, refused: first.refused.map((r) => r.reason) }, 'no run starts, also not a day later').toEqual({
      started: ['dev'],
      refused: [],
    });
  });

  it('does not count against workflow.max_review_tasks: the pause never waits for work only the owner moves', () => {
    const p = project({ workflow: { mode: 'parallel', max_review_tasks: 1 } });
    chain(p, how);
    expect(tasks.next(p.id, 'test').task).toBeNull();
    expect(reviewQueueFull(mdb.repos, p)).toBeNull();
  });
});

describe('pause after cycle', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  it.each(EACH)(
    'ends while a cycle task waits behind an %s: it is left over, no test the drain waits for',
    async (how) => {
      const tokens = new TokenService({ repos: mdb.repos });
      const secret = tokens.create({ scope: 'owner' }).secret;
      app = await buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master' }),
        logger: pino({ level: 'silent' }),
        db: mdb,
        tokens,
        git: new FakeGitProvider(),
      });
      const p = project({});
      const { b } = chain(p, how);
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${p.slug}/pause-points`,
        headers: { authorization: `Bearer ${secret}` },
        payload: { after_cycle: true },
      });
      const point = res.json() as PausePoint;
      expect(res.statusCode, res.body).toBe(201);
      expect(point.waiting ?? []).not.toContain(`${b.key} in review, waits for a test run`);
      expect(mdb.repos.projects.get(p.id)?.status).toBe('paused');
    },
  );
});

describe('waitsForDevWork follows the test selection', () => {
  const add = (p: Project, data: object) =>
    mdb.repos.tasks.create({ project_id: p.id, title: 'task', status: 'review', ...data } as never) as Task;
  /** Whether a test run could take `t`, and the keys it waits for by the gate. */
  const views = (p: Project, t: Task, service = tasks) => ({
    testable: !service.next(p.id, 'test', { explain: true }).skipped?.some((s) => s.key === t.key),
    waits: waitsForDevWork(mdb.repos, t).map((b) => b.key),
  });

  it.each(['ready', 'blocked', 'backlog', 'waiting', 'verified'] as const)('a dependency that is %s', (status) => {
    const p = project({});
    const dep = add(p, { status });
    const t = add(p, { depends_on: [dep.id] });
    expect(views(p, t)).toEqual({ testable: false, waits: [dep.key] });
  });

  it.each(['done', 'review', 'cancelled'] as const)('a dependency that is %s holds nothing', (status) => {
    const p = project({});
    const t = add(p, { depends_on: [add(p, { status }).id] });
    expect(views(p, t)).toEqual({ testable: true, waits: [] });
  });

  it('a dependency in progress is only briefly in the way: the task still counts', () => {
    const p = project({});
    const t = add(p, { depends_on: [add(p, { status: 'in_progress' }).id] });
    expect(views(p, t)).toEqual({ testable: false, waits: [] });
  });

  it('a design in review only while its review item is open', () => {
    const p = project({});
    const design = add(p, { type: 'design' });
    const t = add(p, { depends_on: [design.id] });
    expect(views(p, t).waits).toEqual([]);
    mdb.repos.inbox.create({
      project_id: p.id,
      type: 'approval',
      gate: 'design',
      title: 'Review the design',
      task_ids: [design.id],
    } as never);
    expect(views(p, t)).toEqual({ testable: false, waits: [design.key] });
  });

  it('a verified subtask holds its parent only while parents complete on done', () => {
    for (const on of ['done', 'review'] as const) {
      const p = mdb.repos.projects.create({
        slug: `parents-${on}`,
        name: on,
        config_overrides: { review: { complete_parent_on: on } },
      } as never) as Project;
      const parent = add(p, {});
      const verified = add(p, { status: 'verified', parent_id: parent.id });
      const service = new TaskService({ db: mdb, completeParentOn: () => on });
      expect(views(p, parent, service), on).toEqual(
        on === 'done' ? { testable: false, waits: [verified.key] } : { testable: true, waits: [] },
      );
      const waiting = add(p, { status: 'waiting', parent_id: parent.id });
      expect(views(p, parent, service).waits, on).toContain(waiting.key);
    }
  });
});
