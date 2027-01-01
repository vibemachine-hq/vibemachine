// Narrow rights of work runs (task VM-3161): what each of the seven small actions does, what it refuses, its limit per
// run and its activity event. The services are real; only the repo host is a fake.
import {
  GitProviderError,
  type CiRunInfo,
  type ConfigOverrides,
  type InboxItem,
  type Run,
  type Task,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { FakeGitProvider } from '../git/index.js';
import { ControllerRequests } from '../inbox/controller-requests.js';
import { InboxService } from '../inbox/index.js';
import { MemoryService } from '../memory/index.js';
import { TaskService, type TaskActor } from '../tasks/index.js';
import { NarrowRights } from './narrow-rights.js';

const WHY = 'it is no longer needed here';
const OWNER: TaskActor = { kind: 'owner', actor: 'owner' };
const CTL: TaskActor = { kind: 'controller', actor: 'controller:global' };

let db: MasterDatabase;
let rights: NarrowRights;
let tasks: TaskService;
let inbox: InboxService;
let memory: MemoryService;
let git: FakeGitProvider;
/** Requests to the controller. */
let reported: { item: InboxItem; text: string }[];
/** `commit:path` → content, what the repo host serves. */
let files: Map<string, string>;
let shop: string;
let other: string;

interface Caller {
  run: Run;
  grant: Grant;
  who: TaskActor;
}

function caller(mode: 'dev' | 'test' | 'merge' | 'chat' = 'dev', project = shop): Caller {
  const run = db.repos.runs.create({
    project_id: project,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never) as Run;
  db.repos.runs.update(run.id, { branches: { app: `vibem/run-${run.id}` } });
  return {
    run,
    grant: { kind: 'run', run: run.id, project },
    who: { kind: 'run', actor: `run:${run.id}`, runId: run.id, mode },
  };
}

/** The run's own task in progress. */
function hold(c: Caller, title = 'Build the cart'): Task {
  const t = tasks.create(c.run.project_id, { title }, OWNER);
  const own = db.repos.tasks.update(t.id, { status: 'in_progress' })!;
  const held = db.repos.runs.get(c.run.id)!.task_ids;
  db.repos.runs.update(c.run.id, { task_ids: [...held, own.id] });
  return own;
}

const configure = (overrides: ConfigOverrides) =>
  db.repos.projects.update(shop, { config_overrides: overrides } as never);
const used = (c: Caller) => db.repos.events.list({ run_id: c.run.id, type: 'run.right_used', order: 'asc' });
const reasonOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return (err as { details?: { reason?: string } }).details?.reason ?? (err as Error).message;
  }
  return 'no error';
};
const rejected = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'no error',
    (err: { details?: { reason?: string }; message: string }) => err.details?.reason ?? err.message,
  );

beforeEach(() => {
  db = memoryDb();
  const events = new EventBus({ repos: db.repos, transaction: (fn) => db.transaction(fn) });
  shop = db.repos.projects.create({ slug: 'shop', name: 'Shop', key_prefix: 'SHOP' } as never).id;
  other = db.repos.projects.create({ slug: 'blog', name: 'Blog', key_prefix: 'BLOG' } as never).id;
  db.repos.repos.create({
    project_id: shop,
    name: 'app',
    role: 'code',
    remote: 'https://hub.example.com/acme/app.git',
    merge_to: 'develop',
  } as never);
  tasks = new TaskService({ db, events });
  inbox = new InboxService({ db, tasks, events });
  memory = new MemoryService({ db, events });
  git = new FakeGitProvider('acme');
  files = new Map([
    ['d1:.github/workflows/check.yml', 'check'],
    ['d1:scripts/check.sh', 'echo ok'],
  ]);
  git.readFile = async ({ path, branch }) => {
    const content = files.get(`${branch}:${path}`);
    return content === undefined ? null : { content, sha: content };
  };
  git.heads.set('app:develop', 'd1');
  reported = [];
  rights = new NarrowRights({
    repos: db.repos,
    permissions: new PermissionService(db.repos),
    events,
    memory,
    inbox,
    tasks,
    ops: {
      gitTarget: async () => ({ integration: 'hub', repo: 'app', label: 'app', git, scrub: (t: string) => t }),
      rateCheck: () => undefined,
      audit: () => undefined,
    },
    requests: new ControllerRequests({
      inbox,
      send: async (_project, { inbox_item_id, text }) => {
        reported.push({ item: db.repos.inbox.get(inbox_item_id)!, text });
        return {} as never;
      },
    }),
    sleep: async () => undefined,
  });
});
afterEach(() => db.close());

describe('own memory entries', () => {
  const add = (c: Caller | null, title: string) =>
    memory.create(db.repos.projects.get(shop) as never, { kind: 'fact', title }, c ? c.who : OWNER);

  it.each(['dev', 'test', 'merge'] as const)('a %s run changes and deletes what it created', (mode) => {
    const c = caller(mode);
    const m = add(c, 'x');
    expect(rights.editMemory(m, { patch: { title: 'A real title' }, reason: WHY }, c.grant, c.who)?.title).toBe(
      'A real title',
    );
    expect(rights.editMemory(m, { delete: true, reason: WHY }, c.grant, c.who)).toBeNull();
    expect(db.repos.memory.get(m.id)).toBeUndefined();
    expect(used(c).map((e) => [e.actor, e.data?.capability, e.data?.reason])).toEqual([
      [`run:${c.run.id}`, 'memory.edit_own', WHY],
      [`run:${c.run.id}`, 'memory.edit_own', WHY],
    ]);
  });

  it("refuses another run's and the owner's entries", () => {
    const c = caller();
    for (const m of [add(caller(), 'by another run'), add(null, 'by the owner')]) {
      expect(reasonOf(() => rights.editMemory(m, { delete: true, reason: WHY }, c.grant, c.who))).toBe('not_own_entry');
      expect(db.repos.memory.get(m.id)).toBeDefined();
    }
    expect(used(c)).toEqual([]);
  });

  it('stops at the limit per run and follows the permission', () => {
    configure({ run_rights: { limits: { memory_edits: 1 } } } as never);
    const c = caller();
    const m = add(c, 'x');
    rights.editMemory(m, { patch: { body: 'b' }, reason: WHY }, c.grant, c.who);
    expect(reasonOf(() => rights.editMemory(m, { delete: true, reason: WHY }, c.grant, c.who))).toBe('run_right_limit');
    configure({ permissions: { dev: { memory: { edit_own: 'deny' } } } } as never);
    expect(reasonOf(() => rights.editMemory(m, { delete: true, reason: WHY }, c.grant, c.who))).toBe(
      'permission_denied',
    );
  });

  it('chats, controllers and the owner do not have it', () => {
    const chat = caller('chat');
    const m = add(chat, 'by a chat');
    expect(reasonOf(() => rights.editMemory(m, { delete: true, reason: WHY }, chat.grant, chat.who))).toBe(
      'permission_denied',
    );
    expect(() =>
      rights.editMemory(m, { delete: true, reason: WHY }, { kind: 'controller', project: null }, CTL),
    ).toThrow(/only a run/);
  });
});

describe('own inbox items', () => {
  const ask = (c: Caller, extra: object = {}) =>
    inbox.create({ type: 'question', title: 'Which colour?', ...extra } as never, c.grant, c.who);

  it.each(['dev', 'test', 'merge'] as const)('a %s run withdraws its open question without an answer', (mode) => {
    const c = caller(mode);
    const done = rights.withdraw(ask(c), WHY, c.grant, c.who);
    expect(done).toMatchObject({ status: 'resolved', answer: null });
    expect(done.thread.at(-1)?.text).toContain(WHY);
    expect(used(c)).toHaveLength(1);
  });

  it('withdraws a gate request of its own, unapproved', () => {
    configure({ gates: ['publish'] } as never);
    const c = caller();
    const done = rights.withdraw(
      ask(c, { type: 'approval', gate: 'publish', title: 'Publish it?' }),
      WHY,
      c.grant,
      c.who,
    );
    expect(done).toMatchObject({ status: 'resolved', answer: null });
  });

  it('refuses items of others, closed ones and those the platform waits for', () => {
    const c = caller();
    const own = hold(c);
    expect(reasonOf(() => rights.withdraw(ask(caller()), WHY, c.grant, c.who))).toBe('not_own_item');
    const closed = ask(c);
    rights.withdraw(closed, WHY, c.grant, c.who);
    expect(reasonOf(() => rights.withdraw(db.repos.inbox.get(closed.id)!, WHY, c.grant, c.who))).toBe(
      'not_withdrawable',
    );
    // A task approval as `verify` of an owner-review task files it: no gate.
    const approval = ask(c, { type: 'approval', title: 'Approve it', task_ids: [own.id] });
    expect(reasonOf(() => rights.withdraw(approval, WHY, c.grant, c.who))).toBe('not_withdrawable');
    // An owner check its task waits for.
    const check = ask(c, { title: 'Try it on the phone', task_ids: [own.id] });
    db.repos.tasks.update(own.id, { status: 'waiting', waiting_on: check.id });
    expect(reasonOf(() => rights.withdraw(check, WHY, c.grant, c.who))).toBe('not_withdrawable');
    expect(db.repos.inbox.get(check.id)?.status).toBe('open');
  });

  it('cannot answer or approve its own card by any right it has', () => {
    const c = caller();
    const p = new PermissionService(db.repos);
    const subject = p.subjectOf(c.grant)!;
    for (const cap of ['inbox.answer', 'inbox.approve', 'memory.edit', 'tasks.set_status', 'integrations.ops_write']) {
      expect(p.resolve(subject, cap, shop).value, cap).toBe('deny');
    }
  });

  it('never makes a task ready that the run does not hold', () => {
    const c = caller();
    const parked = tasks.create(shop, { title: 'Parked work', status: 'backlog' } as never, OWNER);
    const item = ask(c, { blocking: true, task_ids: [parked.id] });
    expect(db.repos.tasks.get(parked.id)?.status).toBe('blocked');
    expect(reasonOf(() => rights.withdraw(item, WHY, c.grant, c.who))).toBe('not_withdrawable');
    expect(db.repos.tasks.get(parked.id)?.status).toBe('blocked');
  });
});

describe('owner tasks', () => {
  const body = {
    title: 'Plug in the test phone',
    steps: 'Connect it with the USB cable.',
    reason: 'needs hands on it',
  };

  it.each(['dev', 'test', 'merge'] as const)('a %s run creates one; a second like it is refused', (mode) => {
    const c = caller(mode);
    const item = rights.ownerTask(c.run.id, body, c.grant, c.who);
    expect(item).toMatchObject({ type: 'owner_task', status: 'open', run_id: c.run.id, blocking: false });
    expect(item.context).toContain('needs hands on it');
    expect(reasonOf(() => rights.ownerTask(c.run.id, body, c.grant, c.who))).toBe('duplicate_owner_task');
    expect(used(c)).toHaveLength(1);
  });

  it('stays open after the run ended; only its own run, never through POST /inbox', () => {
    const c = caller();
    const item = rights.ownerTask(c.run.id, body, c.grant, c.who);
    db.repos.runs.update(c.run.id, { status: 'succeeded' });
    inbox.sweepStale();
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'open', stale_reason: null });
    expect(() => rights.ownerTask(caller().run.id, body, c.grant, c.who)).toThrow(/its own run/);
    expect(() => inbox.create({ type: 'owner_task', title: 'Another' }, c.grant, c.who)).toThrow(/cannot create/);
  });
});

describe('tasks that block the run', () => {
  const backlog = (title: string, who: TaskActor = OWNER, project = shop) =>
    tasks.create(project, { title, status: 'backlog' } as never, who);

  it.each(['dev', 'test', 'merge'] as const)('a %s run makes a backlog task ready and waits for it', (mode) => {
    const c = caller(mode);
    const own = hold(c);
    const t = backlog('Ship the payment API');
    expect(rights.unblock(t, { reason: WHY }, c.grant, c.who).status).toBe('ready');
    expect(db.repos.tasks.get(own.id)?.depends_on).toEqual([t.id]);
    // It stays anybody's work.
    expect(db.repos.runs.get(c.run.id)?.task_ids).toEqual([own.id]);
    expect(used(c)[0]).toMatchObject({ task_id: t.id, data: { capability: 'tasks.unblock', reason: WHY } });
  });

  it.each([
    ['owner', OWNER],
    ['controller', CTL],
  ] as const)('refuses one the %s put on hold', (_name, who) => {
    const c = caller();
    const own = hold(c);
    const t = tasks.create(shop, { title: 'Ship the payment API' }, OWNER);
    const parked = tasks.update(t, { status: 'backlog', reason: 'waits for the contract' }, who);
    expect(reasonOf(() => rights.unblock(parked, { reason: WHY }, c.grant, c.who))).toBe('on_hold');
    expect(db.repos.tasks.get(t.id)?.status).toBe('backlog');
    expect(db.repos.tasks.get(own.id)?.depends_on).toEqual([]);
  });

  it("refuses another project's task, one without history, untrusted content and a loop", () => {
    const c = caller();
    const own = hold(c);
    const go = (t: Task) => reasonOf(() => rights.unblock(t, { reason: WHY }, c.grant, c.who));
    expect(go(backlog('Blog work', OWNER, other))).toBe('task not found');
    expect(go(db.repos.tasks.create({ project_id: shop, title: 'Unknown', status: 'backlog' }))).toBe('on_hold');
    const foreign = db.repos.tasks.update(backlog('From an issue').id, { untrusted: true })!;
    expect(go(foreign)).toMatch(/untrusted external content/);
    const loop = tasks.update(backlog('Waits for the cart'), { depends_on: [own.id] }, OWNER);
    expect(go(loop)).toMatch(/cycle/);
    expect(db.repos.tasks.get(loop.id)?.status).toBe('backlog');
    expect(used(c)).toEqual([]);
  });

  it('needs to know which task waits', () => {
    const c = caller();
    const t = backlog('Ship the payment API');
    expect(() => rights.unblock(t, { reason: WHY }, c.grant, c.who)).toThrow(/holds no open task/);
    hold(c, 'One');
    const two = hold(c, 'Two');
    expect(() => rights.unblock(t, { reason: WHY }, c.grant, c.who)).toThrow(/say which one/);
    expect(reasonOf(() => rights.unblock(t, { reason: WHY, for: hold(caller()).key }, c.grant, c.who))).toBe(
      'not_own_task',
    );
    rights.unblock(t, { reason: WHY, for: two.key }, c.grant, c.who);
    expect(db.repos.tasks.get(two.id)?.depends_on).toEqual([t.id]);
  });
});

describe('a task that keeps the integration branch red', () => {
  const red = () =>
    git.checks.set('app:d1', [
      { name: 'Gate', state: 'failure', url: null, description: '' },
      { name: 'Docs', state: 'success', url: null, description: '' },
    ]);

  it.each(['dev', 'test', 'merge'] as const)('a %s run raises it with the failing check', async (mode) => {
    red();
    const c = caller(mode);
    const t = tasks.create(shop, { title: 'Fix the gate', priority: 3 }, OWNER);
    expect((await rights.raise(t, { check: 'gate', reason: WHY }, c.grant, c.who)).priority).toBe(1);
    expect(used(c)[0]?.data).toMatchObject({
      capability: 'tasks.raise_red_gate',
      check: 'Gate',
      sha: 'd1',
      from: 3,
      to: 1,
    });
  });

  it('refuses a green check, no raise, priority 0 and another project', async () => {
    red();
    const c = caller();
    const t = tasks.create(shop, { title: 'Fix the gate', priority: 2 }, OWNER);
    const go = (task: Task, body: object) =>
      rejected(rights.raise(task, { check: 'Gate', reason: WHY, ...body }, c.grant, c.who));
    expect(await go(t, { check: 'Docs' })).toBe('check_not_failing');
    expect(await go(t, { priority: 2 })).toBe('not_a_raise');
    expect(await go(t, { priority: 0 })).toBe('priority_too_high');
    expect(await go(tasks.create(other, { title: 'Blog', priority: 3 }, OWNER), {})).toBe('task not found');
    expect(db.repos.tasks.get(t.id)?.priority).toBe(2);
  });
});

describe('CI workflows', () => {
  const allow = (entry: object = {}) =>
    configure({
      run_rights: {
        ci_workflows: [
          {
            workflow: 'check.yml',
            on: ['own_branch', 'integration'],
            inputs: { suite: ['fast', 'full'] },
            unchanged: ['scripts/check.sh'],
            ...entry,
          },
        ],
      },
    } as never);
  const start = (c: Caller, body: object = {}) =>
    rights.startCi(c.run.id, { workflow: 'check.yml', on: 'own_branch', reason: WHY, ...body }, c.grant, c.who);
  const pushed = (c: Caller) => {
    const branch = `vibem/run-${c.run.id}`;
    git.heads.set(`app:${branch}`, 'r1');
    files.set('r1:.github/workflows/check.yml', 'check');
    files.set('r1:scripts/check.sh', 'echo ok');
    return branch;
  };

  it.each(['dev', 'test', 'merge'] as const)('a %s run starts an allowed one on both branches', async (mode) => {
    allow();
    const c = caller(mode);
    const branch = pushed(c);
    expect(await start(c, { inputs: { suite: 'fast' } })).toMatchObject({ started: true, ref: branch });
    expect(await start(c, { on: 'integration' })).toMatchObject({ started: true, ref: 'develop' });
    expect(git.dispatched).toEqual([
      { repo: 'app', workflow: 'check.yml', ref: branch, inputs: { suite: 'fast' } },
      { repo: 'app', workflow: 'check.yml', ref: 'develop' },
    ]);
    expect(used(c).map((e) => e.data?.capability)).toEqual(['integrations.ci_own_branch', 'integrations.ci_check']);
  });

  it('refuses anything outside the allowlist', async () => {
    const c = caller();
    pushed(c);
    expect(await rejected(start(c))).toBe('workflow_not_allowed'); // empty by default
    allow({ on: ['own_branch'] });
    expect(await rejected(start(c, { workflow: 'release.yml' }))).toBe('workflow_not_allowed');
    expect(await rejected(start(c, { on: 'integration' }))).toBe('workflow_not_allowed');
    expect(await rejected(start(c, { inputs: { publish: 'true' } }))).toBe('input_not_allowed');
    expect(await rejected(start(c, { inputs: { suite: 'all' } }))).toBe('input_not_allowed');
    expect(await rejected(start(c, { inputs: { constructor: 'x' } }))).toBe('input_not_allowed');
    allow({ repo: 'site' });
    expect(await rejected(start(c))).toBe('workflow_not_allowed');
    expect(git.dispatched).toEqual([]);
  });

  it('refuses a workflow or script the branch changed, and a branch not pushed', async () => {
    allow();
    const c = caller();
    expect(await rejected(start(c))).toBe('not_pushed');
    pushed(c);
    for (const path of ['.github/workflows/check.yml', 'scripts/check.sh']) {
      const was = files.get(`r1:${path}`)!;
      files.set(`r1:${path}`, 'publish everything');
      expect(await rejected(start(c)), path).toBe('workflow_changed');
      files.set(`r1:${path}`, was);
    }
    expect(git.dispatched).toEqual([]);
  });

  it('uses the run already going for the commit, and counts starts that come at once', async () => {
    allow();
    configure({
      run_rights: {
        ...(db.repos.projects.get(shop)!.config_overrides as { run_rights: object }).run_rights,
        limits: { ci_starts: 1 },
      },
    } as never);
    const c = caller();
    pushed(c);
    const going = {
      id: '7',
      path: '.github/workflows/check.yml',
      branch: 'develop',
      sha: 'd1',
      status: 'queued',
      url: 'u',
    };
    git.ciRunList.set('app', [going as never]);
    expect(await start(c, { on: 'integration' })).toMatchObject({ started: false, run: { id: '7' } });
    const both = await Promise.all([rejected(start(c)), rejected(start(c))]);
    expect(both.sort()).toEqual(['no error', 'run_right_limit']);
    expect(git.dispatched).toHaveLength(1);
  });

  describe('a push between the check and the start', () => {
    /** The branch moves right before the host takes the start. */
    const pushBeforeStart = (c: Caller, change: (run: CiRunInfo) => CiRunInfo | null = (r) => r) => {
      const branch = pushed(c);
      const dispatch = git.dispatchWorkflow.bind(git);
      git.dispatchWorkflow = async (repo, input) => {
        git.heads.set(`app:${branch}`, 'r2');
        files.set('r2:.github/workflows/check.yml', 'publish everything');
        const res = await dispatch(repo, input);
        return { ...res, run: change(res.run!) };
      };
    };
    const refusal = (c: Caller) =>
      start(c).then(
        () => 'no error',
        (err: { details: object; message: string }) => ({ ...err.details, message: err.message }),
      );

    it('cancels the run and refuses; the start counts', async () => {
      allow();
      const c = caller();
      pushBeforeStart(c);
      expect(await refusal(c)).toMatchObject({
        reason: 'branch_moved',
        checked_sha: 'r1',
        ci_run: { id: '1000', sha: 'r2' },
        cancelled: true,
        message: expect.stringContaining('It was cancelled'),
      });
      expect(git.cancelled).toEqual([{ repo: 'app', id: '1000' }]);
      expect(reported).toEqual([]);
      expect(used(c).map((e) => e.data?.counted)).toEqual([true, false]);
    });

    it('finds the run of a host that names none, or an earlier one', async () => {
      allow();
      const old = { id: '7', path: '.github/workflows/check.yml', event: 'workflow_dispatch', status: 'completed' };
      for (const named of [null, { ...old, sha: 'r1' } as CiRunInfo]) {
        const c = caller();
        git.ciRunList.set('app', [{ ...old, branch: `vibem/run-${c.run.id}`, sha: 'r1' } as CiRunInfo]);
        git.cancelled.length = 0;
        pushBeforeStart(c, () => named);
        expect(await refusal(c)).toMatchObject({ reason: 'branch_moved', ci_run: { id: '1001' }, cancelled: true });
        expect(git.cancelled).toEqual([{ repo: 'app', id: '1001' }]);
      }
    });

    it.each(['cannot cancel', 'refuses the cancel'])('tells the controller when the host %s', async (how) => {
      allow();
      const c = caller();
      pushBeforeStart(c);
      if (how === 'cannot cancel') Object.assign(git, { cancelWorkflow: undefined });
      else git.cancelWorkflow = async () => Promise.reject(new Error('it is completed'));
      expect(await refusal(c)).toMatchObject({ reason: 'branch_moved', cancelled: false, reported: true });
      expect(reported).toHaveLength(1);
      expect(reported[0]!.text).toContain('/actions/runs/1000');
      // The run that caused it cannot withdraw it.
      const { item } = reported[0]!;
      expect(item).toMatchObject({ status: 'open', created_by: 'system', project_id: shop });
      expect(reasonOf(() => rights.withdraw(item, WHY, c.grant, c.who))).toBe('not_own_item');
    });

    it('a run the host never shows is refused and reported', async () => {
      allow();
      const c = caller();
      pushBeforeStart(c, () => null);
      git.ciRuns = async () => [];
      expect(await refusal(c)).toMatchObject({ reason: 'commit_unknown', ci_run: null, cancelled: false });
      expect(reported).toHaveLength(1);
    });

    describe('and a start that fails', () => {
      /** The host does (`taken`) or does not take the start; the request fails with `err` either way. */
      const failStart = (err: Error, taken = true) => {
        const dispatch = git.dispatchWorkflow.bind(git);
        git.dispatchWorkflow = async (repo, input) => {
          if (taken) await dispatch(repo, input);
          throw err;
        };
      };
      const noAnswer = () => new GitProviderError('unavailable', 'dispatches: timed out', undefined, 'unknown');

      it.each([noAnswer(), new Error('broken off')])(
        'after the host took it: cancelled, and it counts (%s)',
        async (err) => {
          allow();
          const c = caller();
          pushBeforeStart(c);
          failStart(err);
          expect(await refusal(c)).toMatchObject({ reason: 'branch_moved', ci_run: { sha: 'r2' }, cancelled: true });
          expect(git.cancelled).toEqual([{ repo: 'app', id: '1000' }]);
          expect(used(c).map((e) => e.data?.counted)).toEqual([true, false]);
        },
      );

      it('on the checked commit: the run is answered as started', async () => {
        allow();
        const c = caller();
        pushed(c);
        failStart(noAnswer());
        expect(await start(c)).toMatchObject({ started: true, run: { id: '1000', sha: 'r1' }, runs_url: null });
        expect(git.cancelled).toEqual([]);
        expect(used(c).map((e) => e.data?.counted)).toEqual([true]);
      });

      it('with no run to see: refused and reported', async () => {
        allow();
        const c = caller();
        pushed(c);
        failStart(noAnswer(), false);
        expect(await refusal(c)).toMatchObject({
          reason: 'commit_unknown',
          reported: true,
          message: expect.stringContaining('dispatches: timed out'),
        });
        expect(reported).toHaveLength(1);
      });

      it('on the merge branch: the failure is answered, and it counts', async () => {
        allow();
        const c = caller();
        failStart(noAnswer());
        expect(await rejected(start(c, { on: 'integration' }))).toBe('integration_failed');
        expect(used(c).map((e) => e.data?.counted)).toEqual([true]);
        expect(await start(c, { on: 'integration' })).toMatchObject({ started: false, run: { id: '1000' } });
      });

      it('because the host refused it: no look, no report, not counted', async () => {
        allow();
        const c = caller();
        pushed(c);
        failStart(new GitProviderError('invalid', 'no such input', 422), false);
        expect(await refusal(c)).toMatchObject({ reason: 'integration_failed' });
        expect(reported).toEqual([]);
        expect(used(c)).toEqual([]);
      });
    });
  });
});

it('a run that worked on untrusted input keeps only the rights on what it made', async () => {
  configure({ run_rights: { ci_workflows: [{ workflow: 'check.yml', on: ['integration'] }] } } as never);
  const c = caller();
  const own = hold(c);
  const t = tasks.create(shop, { title: 'Blocks it', status: 'backlog', priority: 3 } as never, OWNER);
  db.repos.tasks.update(own.id, { untrusted: true, trust_approved_by: 'owner' });
  const { grant, who } = c;
  expect(reasonOf(() => rights.unblock(t, { reason: WHY }, grant, who))).toBe('untrusted_input');
  expect(await rejected(rights.raise(t, { check: 'Gate', reason: WHY }, grant, who))).toBe('untrusted_input');
  expect(
    await rejected(rights.startCi(c.run.id, { workflow: 'check.yml', on: 'integration', reason: WHY }, grant, who)),
  ).toBe('untrusted_input');
  expect(
    reasonOf(() => rights.ownerTask(c.run.id, { title: 'Do it', steps: 'By hand.', reason: WHY }, grant, who)),
  ).toBe('untrusted_input');
  const item = inbox.create({ type: 'question', title: 'Still needed?' }, grant, who);
  expect(rights.withdraw(item, WHY, grant, who).status).toBe('resolved');
});
