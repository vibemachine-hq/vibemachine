// Agent decisions in the inbox (task VM-97): every `vibem assume` raises a low-urgency `assumption` item linked to the
// task and the run; OK confirms it, Change creates a "Revisit assumption" task, Discuss hands it to the project
// controller; it auto-confirms after 48 h by default (configurable globally and per project, null = never).
import {
  ANSWERED_ASSUMPTION_PREFIX,
  ASSUMPTION_RISK_LABELS,
  ASSUMPTION_RISKS,
  recordedWithoutCard,
  type EventEnvelope,
  type InboxItem,
  type Project,
  type Task,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { discussMessage } from '../src/inbox/service.js';
import { eventOf, PushService } from '../src/push/service.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;
const HOUR = 3_600_000;

beforeEach(async () => {
  clock = Date.parse('2026-11-25T12:00:00Z');
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

function runToken(): { token: string; runId: string } {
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
async function call<T = InboxItem>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const getTask = async (key: string) => (await call<Task>('GET', `/tasks/${key}`)).body;
const getItem = async (id: string) => (await call('GET', `/inbox/${id}`)).body;
const listInbox = async (q = '') =>
  (await call<{ items: InboxItem[] }>('GET', `/inbox?type=assumption${q}`)).body.items;

/**
 * A task started by a run that records `text` as an assumption; returns the task, the item and the run. `risky` (the
 * default here) asks for an inbox card (VM-1621); with null (no flag), `inbox.assumption_cards: risky_only` records it quietly.
 */
async function assume(
  text = 'Used SQLite WAL mode for the sync cache\nWAL keeps readers off the writer.',
  risky: boolean | null = true,
) {
  const run = runToken();
  const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'sync cache', allow_duplicate: true }))
    .body;
  expect((await call('POST', `/tasks/${t.key}/start`, undefined, run.token)).status).toBe(200);
  const res = await call<Task>(
    'POST',
    `/tasks/${t.key}/assumptions`,
    { text, ...(risky === null ? {} : { risky }) },
    run.token,
  );
  expect(res.status).toBe(200);
  const items = await listInbox();
  const item = items.find((i) => i.task_ids.includes(t.id))!;
  return { task: res.body, item, run };
}

describe('vibem assume raises an agent decision', () => {
  it('creates a low-urgency assumption item linked to the task and the run, not pushed by default', async () => {
    const { task, item, run } = await assume();
    expect(item).toMatchObject({
      type: 'assumption',
      title: 'Used SQLite WAL mode for the sync cache',
      urgency: 'low',
      blocking: false,
      status: 'open',
      task_ids: [task.id],
      run_id: run.runId,
      project_id: project.id,
      default_option: 'ok',
      auto_resolve_after: 48 * 60,
      auto_resolve_at: '2026-11-27T12:00:00.000Z',
    });
    expect(item.options.map((o) => [o.key, o.label])).toEqual([
      ['ok', 'OK'],
      ['change', 'Change'],
    ]);
    expect(item.context).toContain('WAL keeps readers off the writer.');
    expect(item.context).toContain(`Task ${task.key}: sync cache`);
    // The task keeps the assumption with the item's marker; the task stays in progress (never blocked).
    expect(task.status).toBe('in_progress');
    expect(task.assumptions).toHaveLength(1);
    expect(task.assumptions[0]).toContain('Used SQLite WAL mode');
    expect(task.assumptions[0]).toContain(`(inbox ${item.id}; open until answered)`);
  });

  it('routes pushes through inbox_assumption, which has no channel by default', () => {
    const push = new PushService({
      repos: mdb.repos,
      vault: { get: () => ({}), reveal: () => '', put: () => ({}) },
    } as never);
    const created = (item: Partial<InboxItem>): EventEnvelope => ({
      seq: 1,
      ts: new Date().toISOString(),
      type: 'inbox.created',
      data: { id: 'i1', title: 'x', context: '', options: [], blocking: false, ...item } as unknown as InboxItem,
    });
    expect(push.payloadFor(eventOf(created({ type: 'assumption', urgency: 'low' })))?.kind).toBe('inbox_assumption');
    expect(push.routed('inbox_assumption', 'webpush')).toBe(false);
    expect(push.routed('inbox_question', 'webpush')).toBe(false);
    expect(push.routed('inbox_blocking', 'webpush')).toBe(true);
  });

  it('cannot be created through POST /inbox', async () => {
    const res = await call('POST', '/inbox', { type: 'assumption', title: 'x' });
    expect(res.status).toBe(403);
  });
});

describe('answers', () => {
  it('OK resolves the item and marks the assumption confirmed', async () => {
    const { task, item } = await assume();
    const res = await call('POST', `/inbox/${item.id}/answer`, { option: 'ok' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('resolved');
    const after = await getTask(task.key);
    expect(after.assumptions[0]).toMatch(new RegExp(`^${ANSWERED_ASSUMPTION_PREFIX}Used SQLite WAL mode`));
    expect(after.assumptions[0]).toContain(`(inbox ${item.id}; OK by the owner)`);
    const tasks = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    expect(tasks.some((t) => t.title.startsWith('Revisit assumption'))).toBe(false);
  });

  it('Change creates a Revisit assumption task linked to the original', async () => {
    const { task, item } = await assume();
    const res = await call('POST', `/inbox/${item.id}/answer`, { option: 'change', text: 'Use a plain file cache' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('answered');
    const tasks = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    const revisit = tasks.find((t) => t.title === `Revisit assumption: ${item.title}`)!;
    expect(revisit).toBeDefined();
    expect(revisit.labels).toContain('assumption');
    expect(revisit.description).toContain('Use a plain file cache');
    expect(revisit.description).toContain('Used SQLite WAL mode for the sync cache');
    expect(revisit.description).toContain(`Affected tasks: ${task.key}`);
    const after = await getTask(task.key);
    expect(after.assumptions[0]).toContain(
      `(inbox ${item.id}; changed by the owner: Use a plain file cache; revisit in ${revisit.key})`,
    );
  });

  it('OK with a note confirms with a comment: resolved, comment on the assumption and in the thread, no task (VM-254)', async () => {
    const { task, item } = await assume();
    const res = await call('POST', `/inbox/${item.id}/answer`, {
      option: 'ok',
      text: 'OK (owner, via controller) — keep WAL, but measure it',
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('resolved');
    const after = await getTask(task.key);
    expect(after.assumptions[0]).toContain(
      `(inbox ${item.id}; OK by the owner: OK (owner, via controller) — keep WAL, but measure it)`,
    );
    expect((await getItem(item.id)).thread.at(-1)).toMatchObject({
      text: 'OK (owner, via controller) — keep WAL, but measure it',
    });
    const tasks = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    expect(tasks.filter((t) => t.title.startsWith('Revisit assumption'))).toHaveLength(0);
  });

  it('Change without a text, and a text with no option, each create exactly one revisit task (VM-254)', async () => {
    const revisits = async () =>
      (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items.filter((t) =>
        t.title.startsWith('Revisit assumption'),
      );
    const first = await assume();
    expect((await call('POST', `/inbox/${first.item.id}/answer`, { option: 'change' })).status).toBe(200);
    expect(await revisits()).toHaveLength(1);
    const second = await assume();
    const res = await call('POST', `/inbox/${second.item.id}/answer`, { text: 'Use a plain file cache' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('answered');
    expect(await revisits()).toHaveLength(2);
  });

  it('Discuss hands the item to the project controller', async () => {
    const { item } = await assume();
    const sent: { item: InboxItem; message: string }[] = [];
    // The controller session is a fake here (run-lifecycle.e2e covers the real handover).
    (app.inbox as unknown as { opts: { discussWith: unknown } }).opts.discussWith = async (
      i: InboxItem,
      message: string,
    ) => {
      sent.push({ item: i, message });
      return { run_id: 'R' };
    };
    const res = await call<{ ok: boolean; run_id: string | null }>('POST', `/inbox/${item.id}/discuss`);
    expect(res.body).toEqual({ ok: true, run_id: 'R' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.item.project_id).toBe(project.id);
    expect(sent[0]!.message).toContain('agent decision');
    expect(sent[0]!.message).toContain('Used SQLite WAL mode');
    expect((await getItem(item.id)).thread.at(-1)?.text).toBe('Discussion requested with the project controller.');
    expect(discussMessage(item)).toContain('- ok: OK (default)');
  });
});

describe('auto-confirm', () => {
  it('confirms after 48 h by default; the expired item stays reviewable', async () => {
    const { task, item } = await assume();
    clock += 47 * HOUR;
    expect(app.inbox!.expireDue()).toBe(0);
    clock += 1 * HOUR;
    expect(app.inbox!.expireDue()).toBe(1);
    const expired = await getItem(item.id);
    expect(expired.status).toBe('expired');
    expect(expired.answer).toMatchObject({ option: 'ok', by: 'auto' });
    expect((await getTask(task.key)).assumptions[0]).toContain(`(inbox ${item.id}; auto-confirmed)`);
    // A later review can still change it.
    const review = await call('POST', `/inbox/${item.id}/answer`, { option: 'change', text: 'No WAL' });
    expect(review.status).toBe(200);
    const after = await getTask(task.key);
    expect(after.assumptions).toHaveLength(1);
    expect(after.assumptions[0]).toContain(`(inbox ${item.id}; changed by the owner: No WAL; revisit in`);
  });

  it('is configurable globally and per project; null = never', async () => {
    expect((await call('PATCH', '/config', { inbox: { auto_resolve_minutes: { assumption: 60 } } })).status).toBe(200);
    expect((await assume('global one')).item.auto_resolve_after).toBe(60);
    expect(
      (await call('PATCH', '/projects/sync-music/config', { inbox: { auto_resolve_minutes: { assumption: 600 } } }))
        .status,
    ).toBe(200);
    expect((await assume('project one')).item.auto_resolve_after).toBe(600);
    expect(
      (
        await call('PATCH', '/projects/sync-music/config', {
          inbox: { auto_resolve_minutes: { assumption: { $null: true } } },
        })
      ).status,
    ).toBe(200);
    const never = (await assume('never one')).item;
    expect(never).toMatchObject({ auto_resolve_after: null, auto_resolve_at: null });
    clock += 365 * 24 * HOUR;
    app.inbox!.expireDue();
    expect((await getItem(never.id)).status).toBe('open');
  });
});

describe('cards (VM-1621: inbox.assumption_cards)', () => {
  it('by default only a risky assumption is a card; the others are recorded confirmed, unannounced', async () => {
    const { task, item } = await assume('Kept the old cache format\nNothing depends on it.', null);
    expect(item).toMatchObject({
      type: 'assumption',
      title: 'Kept the old cache format',
      status: 'expired',
      answer: { option: 'ok', by: 'auto' },
      auto_resolve_at: null,
      task_ids: [task.id],
    });
    expect(item.thread[0]!.text).toMatch(/without an inbox card .*daily digest/);
    // Nothing announced: no inbox event for it in the log (pushes follow inbox.created).
    expect(mdb.repos.events.list({ types: ['inbox'] }).filter((e) => JSON.stringify(e.data).includes(item.id))).toEqual(
      [],
    );
    expect(await listInbox('&status=open')).toEqual([]);
    expect(task.assumptions[0]).toBe(
      `${ANSWERED_ASSUMPTION_PREFIX}Kept the old cache format\nNothing depends on it. (inbox ${item.id}; recorded without a card)`,
    );
    // Still reviewable from the Archive: Change asks for a revisit like an auto-confirmed card.
    const res = await call('POST', `/inbox/${item.id}/answer`, { option: 'change', text: 'Migrate the cache' });
    expect(res.status).toBe(200);
    const after = await getTask(task.key);
    expect(after.assumptions[0]).toContain(`(inbox ${item.id}; changed by the owner: Migrate the cache; revisit in`);
    // risky: false is the same as no flag.
    expect((await assume('not risky', false)).item.status).toBe('expired');
    expect((await assume('risky one', true)).item.status).toBe('open');
  });

  it("a guess about data loss, publishing, money, security or the owner's devices is a card that says so (VM-3122)", async () => {
    const run = runToken();
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'risks' })).body;
    expect((await call('POST', `/tasks/${t.key}/start`, undefined, run.token)).status).toBe(200);
    const url = `/tasks/${t.key}/assumptions`;
    for (const risk of ASSUMPTION_RISKS) {
      expect((await call('POST', url, { text: `Guess ${risk}`, risk }, run.token)).status).toBe(200);
      const item = (await listInbox('&status=open')).find((i) => i.title === `Guess ${risk}`)!;
      expect(item.context).toContain(`**At stake if wrong:** ${ASSUMPTION_RISK_LABELS[risk]}`);
      expect(recordedWithoutCard(item)).toBe(false);
    }
    // A design or naming choice is none of them: no such kind, and without one it is only recorded.
    expect((await call('POST', url, { text: 'The badge sits right', risk: 'design' }, run.token)).status).toBe(400);
    expect((await call('POST', url, { text: 'The badge sits right' }, run.token)).status).toBe(200);
    expect(await listInbox('&status=open')).toHaveLength(ASSUMPTION_RISKS.length);
    const quiet = (await listInbox()).find((i) => i.title === 'The badge sits right')!;
    expect(recordedWithoutCard(quiet)).toBe(true);
    // A card nobody answered is not the same thing, although both are `expired` with OK by auto.
    clock += 49 * HOUR;
    app.inbox!.expireDue();
    const missed = (await listInbox()).find((i) => i.title === 'Guess money')!;
    expect(missed).toMatchObject({ status: 'expired', answer: { option: 'ok', by: 'auto' } });
    expect(recordedWithoutCard(missed)).toBe(false);
  });

  it('all = a card for each, off = none (even risky); per project', async () => {
    expect((await call('PATCH', '/config', { inbox: { assumption_cards: 'all' } })).status).toBe(200);
    expect((await assume('plain', null)).item.status).toBe('open');
    expect((await call('PATCH', '/projects/sync-music/config', { inbox: { assumption_cards: 'off' } })).status).toBe(
      200,
    );
    expect((await assume('risky but off', true)).item.status).toBe('expired');
    expect((await call('PATCH', '/config', { inbox: { assumption_cards: 'bogus' } })).status).toBe(400);
  });
});
