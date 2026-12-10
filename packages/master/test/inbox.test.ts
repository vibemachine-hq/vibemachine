// Inbox API (task 23, SPEC §4.5): blocking questions block and unblock tasks, non-blocking ones record assumptions,
// approvals decide owner reviews, threads, resolve/discuss, visibility per token.
import type { InboxItem, Project, Task, TaskNext } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';
import { HealthItems } from '../src/inbox/health.js';
import { InboxService } from '../src/inbox/service.js';
import { TaskService } from '../src/tasks/index.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let otherCtl: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  otherCtl = tokens.create({ scope: `controller:${other.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(mode: 'dev' | 'test'): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
}
async function call<T = InboxItem>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const getTask = async (key: string) => (await call<Task>('GET', `/tasks/${key}`)).body;
async function inProgressTask(dev: string, title = 'work'): Promise<Task> {
  const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title })).body;
  expect((await call('POST', `/tasks/${t.key}/start`, undefined, dev)).status).toBe(200);
  return t;
}
const options = [
  { key: 'a', label: 'Last modified wins' },
  { key: 'b', label: 'Ask every time' },
];

describe('blocking questions', () => {
  it('block the linked task and unblock it on answer; the answer reaches the next run', async () => {
    const dev = runToken('dev');
    const t = await inProgressTask(dev);
    const asked = await call(
      'POST',
      '/inbox',
      { type: 'question', title: 'Conflict policy?', options, default: 'a', blocking: true, task_ids: [t.key] },
      dev,
    );
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({ project_id: project.id, blocking: true, task_ids: [t.id], status: 'open' });
    expect(asked.body.run_id).not.toBeNull();
    expect((await getTask(t.key)).status).toBe('blocked');
    // The question is the blocker: no extra `blocked` item.
    expect(mdb.repos.inbox.list({ status: 'open' }).map((i) => i.type)).toEqual(['question']);

    const answered = await call('POST', `/inbox/${asked.body.id}/answer`, { option: 'b', text: 'and log it' });
    expect(answered.body).toMatchObject({
      status: 'answered',
      answer: { option: 'b', text: 'and log it', by: 'owner' },
    });
    expect((await getTask(t.key)).status).toBe('ready');
    const next = (await call<TaskNext>('GET', '/projects/sync-music/tasks/next', undefined, runToken('dev'))).body;
    expect(next.task?.key).toBe(t.key);
    expect(next.answers.map((a) => a.id)).toEqual([asked.body.id]);
  });

  it('a task held by two blocking items stays blocked until both are answered or resolved', async () => {
    const dev = runToken('dev');
    const t = await inProgressTask(dev);
    const q1 = (await call('POST', '/inbox', { type: 'question', title: 'q1', blocking: true, task_ids: [t.id] }, dev))
      .body;
    const q2 = (await call('POST', '/inbox', { type: 'question', title: 'q2', blocking: true, task_ids: [t.id] }, dev))
      .body;
    await call('POST', `/inbox/${q1.id}/answer`, { text: 'yes' });
    expect((await getTask(t.key)).status).toBe('blocked');
    expect((await call('POST', `/inbox/${q2.id}/resolve`)).body.status).toBe('resolved');
    expect((await getTask(t.key)).status).toBe('ready');
  });
});

describe('non-blocking questions', () => {
  it('keep the task in progress and record the default as an assumption; the default answer auto-resolves', async () => {
    const dev = runToken('dev');
    const t = await inProgressTask(dev);
    const q = (
      await call(
        'POST',
        '/inbox',
        { type: 'question', title: 'Conflict policy?', options, default: 'a', task_ids: [t.id] },
        dev,
      )
    ).body;
    const task = await getTask(t.key);
    expect(task.status).toBe('in_progress');
    expect(task.assumptions).toEqual([
      `Assumed "Last modified wins" for: Conflict policy? (inbox ${q.id}; open until answered)`,
    ]);
    const answered = await call('POST', `/inbox/${q.id}/answer`, { option: 'a' });
    expect(answered.body.status).toBe('resolved');
    expect((await getTask(t.key)).assumptions).toEqual([
      `Answered: "Last modified wins" for: Conflict policy? (inbox ${q.id}; confirms the assumption)`,
    ]);
  });

  // VM-1425: a revisit only when somebody already worked with the default, at most one per item, none for cancelled work.
  function devRun(): { token: string; runId: string } {
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    return { token: tokens.create({ scope: `run:${run.id}` }).secret, runId: run.id };
  }
  async function ask(dev: string, taskIds: string[], title = 'Conflict policy?'): Promise<InboxItem> {
    return (await call('POST', '/inbox', { type: 'question', title, options, default: 'a', task_ids: taskIds }, dev))
      .body;
  }
  const revisits = () => mdb.repos.tasks.list(project.id).filter((x) => x.title.startsWith('Revisit assumption'));

  it('a different answer while the asking run still works needs no follow-up task', async () => {
    const dev = devRun();
    const t = await inProgressTask(dev.token);
    const q = await ask(dev.token, [t.id]);
    const answered = await call('POST', `/inbox/${q.id}/answer`, { option: 'b' });
    expect(answered.body.status).toBe('answered');
    expect(revisits()).toEqual([]);
    // Task 313: the assumption is no longer open once the owner answered.
    expect((await getTask(t.key)).assumptions).toEqual([
      `Answered: "Ask every time" for: Conflict policy? (inbox ${q.id}; answered before the default "Last modified wins" was used)`,
    ]);
  });

  it('a different answer after the asking run ended creates exactly one follow-up task', async () => {
    const dev = devRun();
    const t = await inProgressTask(dev.token);
    const q = await ask(dev.token, [t.id]);
    mdb.repos.runs.update(dev.runId, { status: 'succeeded' });
    const answered = await call('POST', `/inbox/${q.id}/answer`, { option: 'b' });
    expect(answered.body.status).toBe('answered');
    const [follow, ...more] = revisits();
    expect(more).toEqual([]);
    expect(follow).toMatchObject({ type: 'chore', priority: 1, labels: ['assumption'], status: 'ready' });
    expect(follow?.description).toContain('Ask every time');
    expect(follow?.description).toContain(`Affected tasks: ${t.key}`);
    expect(answered.body.thread.map((m) => m.text)).toContain(`Revisit task: ${follow?.key}.`);
    expect((await getTask(t.key)).assumptions).toEqual([
      `Answered: "Ask every time" for: Conflict policy? (inbox ${q.id}; assumed "Last modified wins"; revisit in ${follow?.key})`,
    ]);
    // A second answer is refused; still one revisit.
    expect((await call('POST', `/inbox/${q.id}/answer`, { option: 'b', text: 'again' })).status).toBe(409);
    expect(revisits()).toHaveLength(1);
  });

  it('a linked task already in review counts as work done on the default', async () => {
    const dev = devRun();
    const t = await inProgressTask(dev.token);
    const q = await ask(dev.token, [t.id]);
    expect((await call('POST', `/tasks/${t.key}/review`, undefined, dev.token)).status).toBe(200);
    await call('POST', `/inbox/${q.id}/answer`, { option: 'b' });
    expect(revisits()).toHaveLength(1);
  });

  it('linked tasks all cancelled: no follow-up task, a note on the item instead', async () => {
    const dev = devRun();
    const t = await inProgressTask(dev.token);
    const q = await ask(dev.token, [t.id]);
    mdb.repos.runs.update(dev.runId, { status: 'succeeded' });
    mdb.repos.tasks.update(t.id, { status: 'cancelled' });
    const answered = await call('POST', `/inbox/${q.id}/answer`, { option: 'b', text: 'never mind' });
    expect(answered.body.status).toBe('answered');
    expect(revisits()).toEqual([]);
    expect(answered.body.thread.map((m) => m.text)).toContain(
      `No revisit task: the linked work is cancelled (${t.key}).`,
    );
  });

  it('an existing revisit of the item is reused, never a second one', async () => {
    const dev = devRun();
    const t = await inProgressTask(dev.token);
    const q = await ask(dev.token, [t.id]);
    mdb.repos.runs.update(dev.runId, { status: 'failed' });
    // Filed by an older master for this item (no thread line): found by its description.
    const old = (
      await call<Task>('POST', '/projects/sync-music/tasks', {
        title: 'Revisit assumption: Conflict policy?',
        description: `The owner answered inbox item ${q.id} differently from the assumed default "a".`,
        labels: ['assumption'],
      })
    ).body;
    await call('POST', `/inbox/${q.id}/answer`, { option: 'b' });
    expect(revisits().map((x) => x.key)).toEqual([old.key]);
    expect((await getTask(t.key)).assumptions[0]).toContain(`revisit in ${old.key})`);
  });
});

describe('approvals of owner reviews', () => {
  async function verifiedTask(): Promise<{ task: Task; item: InboxItem }> {
    const task = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'review me', owner_review: true }))
      .body;
    const dev = runToken('dev');
    await call('POST', `/tasks/${task.key}/start`, undefined, dev);
    await call('POST', `/tasks/${task.key}/review`, undefined, dev);
    await call('POST', `/tasks/${task.key}/verify`, { note: 'all good' }, runToken('test'));
    const item = mdb.repos.inbox.list({ status: 'open', type: 'approval' })[0] as InboxItem;
    return { task, item };
  }

  it('approve → done; the approval is resolved', async () => {
    const { task, item } = await verifiedTask();
    const res = await call('POST', `/inbox/${item.id}/answer`, { option: 'approve' });
    expect(res.body.status).toBe('resolved');
    expect((await getTask(task.key)).status).toBe('done');
  });

  it('reject → ready with the note and attempts + 1', async () => {
    const { task, item } = await verifiedTask();
    await call('POST', `/inbox/${item.id}/answer`, { option: 'reject', text: 'sync loses tags' });
    const after = await getTask(task.key);
    expect(after).toMatchObject({ status: 'ready', attempts: 1 });
    expect(after.handoff).toContain('sync loses tags');
  });
});

describe('items', () => {
  it('threads, discuss, resolve and the illegal moves', async () => {
    const q = (await call('POST', '/inbox', { type: 'decision', title: 'Pick a DB', options, project_id: project.id }))
      .body;
    const msg = await call('POST', `/inbox/${q.id}/messages`, { text: 'Why not both?' }, ctl);
    expect(msg.body.thread).toEqual([
      expect.objectContaining({ by: `controller:${project.id}`, text: 'Why not both?' }),
    ]);
    // A controller notes the request; the owner's also goes to the project controller (task 79), which cannot start
    // here (no node): the thread records the failure, not a request (task 430), and the owner gets the reason.
    const byCtl = await call('POST', `/inbox/${q.id}/discuss`, undefined, ctl);
    expect(byCtl.body).toEqual({ ok: true, run_id: null });
    const byOwner = await call('POST', `/inbox/${q.id}/discuss`);
    expect(byOwner.status).toBe(409);
    expect(mdb.repos.events.list({ types: ['inbox.discuss'], limit: 5 })).toHaveLength(1);
    const thread = mdb.repos.inbox.get(q.id)!.thread.map((m) => `${m.by}: ${m.text}`);
    expect(thread.slice(1, 2)).toEqual([`controller:${project.id}: Discussion requested with the project controller.`]);
    expect(thread[2]).toMatch(/^owner: Discussion request failed: /);
    expect((await call('POST', `/inbox/${q.id}/answer`, { option: 'zzz' })).status).toBe(400);
    expect((await call('POST', `/inbox/${q.id}/answer`, { option: 'a' }, owner, { 'if-match': '"99"' })).status).toBe(
      409,
    );
    expect((await call('POST', `/inbox/${q.id}/answer`, { option: 'a' })).status).toBe(200);
    expect((await call('POST', `/inbox/${q.id}/answer`, { option: 'a' })).status).toBe(409);
    expect((await call('POST', `/inbox/${q.id}/resolve`)).body.status).toBe('resolved');
    expect((await call('POST', `/inbox/${q.id}/resolve`)).status).toBe(409);
  });

  it('creation rules: runtime-only types, tasks of the item project, unique option keys', async () => {
    const dev = runToken('dev');
    expect((await call('POST', '/inbox', { type: 'limit', title: 'x' }, dev)).status).toBe(403);
    expect((await call('POST', '/inbox', { type: 'node', title: 'x' })).status).toBe(403);
    const foreign = mdb.repos.tasks.create({ project_id: mdb.repos.projects.getBySlug('other')!.id, title: 'f' });
    expect((await call('POST', '/inbox', { type: 'question', title: 'x', task_ids: [foreign.key] }, dev)).status).toBe(
      400,
    );
    const dup = [
      { key: 'a', label: '1' },
      { key: 'a', label: '2' },
    ];
    expect((await call('POST', '/inbox', { type: 'question', title: 'x', options: dup }, dev)).status).toBe(400);
    // A global item (owner, no project).
    expect(
      (await call('POST', '/inbox', { type: 'owner_task', title: 'Renew the domain' })).body.project_id,
    ).toBeNull();
  });

  it('visibility: runs see their own items, controllers their project, the owner everything', async () => {
    const devA = runToken('dev');
    const devB = runToken('dev');
    const a = (await call('POST', '/inbox', { type: 'question', title: 'from A' }, devA)).body;
    await call('POST', '/inbox', { type: 'question', title: 'from B' }, devB);
    const global = (await call('POST', '/inbox', { type: 'owner_task', title: 'global' })).body;
    const titles = async (bearer: string, q = '') =>
      (await call<{ items: InboxItem[] }>('GET', `/inbox${q}`, undefined, bearer)).body.items.map((i) => i.title);
    expect(await titles(devA)).toEqual(['from A']);
    expect(await titles(ctl)).toEqual(['from B', 'from A']);
    expect(await titles(owner)).toEqual(['global', 'from B', 'from A']);
    expect(await titles(owner, '?project=global')).toEqual(['global']);
    expect(await titles(owner, '?filter[title][contains]=from&limit=1')).toEqual(['from B']);
    expect((await call('GET', `/inbox/${a.id}`, undefined, devB)).status).toBe(404);
    expect((await call('GET', `/inbox/${a.id}`, undefined, otherCtl)).status).toBe(403);
    expect((await call('GET', `/inbox/${global.id}`, undefined, ctl)).status).toBe(403);
    expect((await call('POST', `/inbox/${a.id}/answer`, { text: 'x' }, devA)).status).toBe(403);
  });
});

describe('muting a health check (VM-145)', () => {
  it('resolves the item, suppresses new items of its key until the mute ends, 0 lifts it; owner only', async () => {
    const health = new HealthItems({ repos: mdb.repos });
    const raise = () => health.raise({ key: 'doctor:disk@N1', title: 'Disk almost full', context: '92 %' });
    const first = raise().item;
    const q = (await call('POST', '/inbox', { type: 'question', title: 'Q?' })).body;

    expect((await call('POST', `/inbox/${first.id}/mute`, { minutes: 60 }, ctl)).status).toBe(403);
    expect((await call('POST', `/inbox/${q.id}/mute`, { minutes: 60 })).status).toBe(400);
    expect((await call('POST', `/inbox/${first.id}/mute`, { minutes: 50_000 })).status).toBe(400);

    const muted = await call('POST', `/inbox/${first.id}/mute`, { minutes: 24 * 60 });
    expect(muted.status).toBe(200);
    expect(muted.body.status).toBe('resolved');
    expect(Date.parse(muted.body.muted_until!)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(muted.body.thread.at(-1)?.text).toMatch(/^Muted for 24 h \(until /);

    // While muted, the check raises nothing new; another key still does.
    expect(raise()).toMatchObject({ created: false, muted: true, item: { id: first.id } });
    expect(health.raise({ key: 'doctor:db', title: 'DB', context: '' }).created).toBe(true);
    expect(mdb.repos.inbox.list({ type: 'health' }).filter((i) => i.dedup_key === 'doctor:disk@N1')).toHaveLength(1);
    // After the mute ends a new episode opens.
    const later = new HealthItems({ repos: mdb.repos, now: () => Date.now() + 25 * 3_600_000 });
    expect(later.raise({ key: 'doctor:disk@N1', title: 'Disk almost full', context: '' }).created).toBe(true);
    const second = health.open('doctor:disk@N1')!;
    mdb.repos.inbox.update(second.id, { status: 'resolved' });

    // Unmute: the key raises again right away.
    const lifted = await call('POST', `/inbox/${first.id}/mute`, { minutes: 0 });
    expect(lifted.body.muted_until).toBeNull();
    expect(lifted.body.thread.at(-1)?.text).toMatch(/^Unmuted/);
    expect(raise().created).toBe(true);
  });
});

describe('"Got it" on health items (VM-447)', () => {
  it('resolves as acknowledged by the owner; quiet until the check recovers; global controller too, never others', async () => {
    const health = new HealthItems({ repos: mdb.repos });
    const raise = () => health.raise({ key: 'doctor:disk@N1', title: 'Disk almost full', context: '92 %' });
    const first = raise().item;
    const q = (await call('POST', '/inbox', { type: 'question', title: 'Q?' })).body;
    expect((await call('POST', `/inbox/${q.id}/acknowledge`)).status).toBe(400);
    expect((await call('POST', `/inbox/${first.id}/acknowledge`, undefined, ctl)).status).toBe(403);

    const acked = await call('POST', `/inbox/${first.id}/acknowledge`);
    expect(acked.status).toBe(200);
    expect(acked.body).toMatchObject({ status: 'resolved', answer: { option: 'acknowledged', by: 'owner' } });
    expect(acked.body.thread.at(-1)?.text).toMatch(
      /^Acknowledged by owner: no new item for this check until it recovers/,
    );
    // Idempotent.
    expect((await call('POST', `/inbox/${first.id}/acknowledge`)).body.version).toBe(acked.body.version);
    // Still failing: no new item (no nagging) …
    expect(raise()).toMatchObject({ created: false, muted: true });
    // … until it recovers; the next failure is a new episode.
    expect(health.resolve('doctor:disk@N1')).toBeNull();
    expect(raise().created).toBe(true);
    // At most 24 h quiet even if it never recovers.
    const second = health.open('doctor:disk@N1')!;
    await call('POST', `/inbox/${second.id}/acknowledge`);
    const later = new HealthItems({ repos: mdb.repos, now: () => Date.now() + 25 * 3_600_000 });
    expect(later.raise({ key: 'doctor:disk@N1', title: 'Disk almost full', context: '' }).created).toBe(true);

    // The global controller may acknowledge (VM-346 standing rights).
    const globalCtl = tokens.create({ scope: 'controller:global' }).secret;
    const db = health.raise({ key: 'doctor:db', title: 'DB', context: '' }).item;
    const byCtl = await call('POST', `/inbox/${db.id}/acknowledge`, undefined, globalCtl);
    expect(byCtl.status).toBe(200);
    expect(byCtl.body.answer?.by).toBe('controller:global');
  });

  it('acknowledges several at once, all or nothing', async () => {
    const health = new HealthItems({ repos: mdb.repos });
    const a = health.raise({ key: 'guard:R1', title: 'Run stopped by the tasks_created guard', context: '' }).item;
    const b = health.raise({ key: 'guard:R2', title: 'Run stopped by the tasks_created guard', context: '' }).item;
    const q = (await call('POST', '/inbox', { type: 'question', title: 'Q?' })).body;
    expect((await call('POST', '/inbox/acknowledge', { ids: [a.id, q.id] })).status).toBe(400);
    expect(mdb.repos.inbox.get(a.id)?.status).toBe('open');
    const res = await call<{ items: InboxItem[] }>('POST', '/inbox/acknowledge', { ids: [a.id, b.id] });
    expect(res.status).toBe(200);
    expect(res.body.items.map((i) => [i.id, i.status, i.answer?.option])).toEqual([
      [a.id, 'resolved', 'acknowledged'],
      [b.id, 'resolved', 'acknowledged'],
    ]);
  });

  it('one-shot items expire after 7 days as resolved', async () => {
    let nowMs = Date.parse('2026-12-02T10:00:00.000Z');
    const health = new HealthItems({ repos: mdb.repos, now: () => nowMs });
    const item = health.raise({ key: 'guard:R9', title: 'Run stopped', context: '', oneShot: true }).item;
    expect(item.auto_resolve_at).toBe('2026-12-09T10:00:00.000Z');
    const inbox = new InboxService({ db: mdb, tasks: new TaskService({ db: mdb }), now: () => nowMs });
    expect(inbox.expireDue()).toBe(0);
    nowMs += 7 * 86_400_000 + 1000;
    expect(inbox.expireDue()).toBe(1);
    expect(mdb.repos.inbox.get(item.id)).toMatchObject({
      status: 'resolved',
      answer: { option: 'expired', by: 'auto' },
    });
  });
});
