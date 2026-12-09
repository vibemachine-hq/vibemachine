// Inbox auto-resolve and owner timezone (task 176, SPEC §17.24): items with a default get an auto-resolve deadline
// (explicit or per type/urgency from config), the sweep applies the default as `auto` and lets blocked tasks
// continue, the item stays `expired` for review; approvals never auto-resolve; quiet hours in the owner timezone
// pause the countdown.
import type { InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let clock: number;
const MIN = 60_000;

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

function runToken(): string {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  return tokens.create({ scope: `run:${run.id}` }).secret;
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
const sweep = () => app.inbox!.expireDue();
const options = [
  { key: 'a', label: 'Last modified wins' },
  { key: 'b', label: 'Ask every time' },
];
async function blockedTask(dev: string, title = 'work'): Promise<Task> {
  const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title })).body;
  expect((await call('POST', `/tasks/${t.key}/start`, undefined, dev)).status).toBe(200);
  return t;
}

describe('auto-resolve deadline', () => {
  it('uses the explicit period, else the config default per type and urgency', async () => {
    const explicit = await call('POST', '/inbox', {
      type: 'question',
      title: 'q1',
      options,
      default: 'a',
      auto_resolve_after: 30,
    });
    expect(explicit.status).toBe(201);
    expect(explicit.body).toMatchObject({ auto_resolve_after: 30, auto_resolve_at: '2026-11-25T12:30:00.000Z' });

    const normal = (await call('POST', '/inbox', { type: 'question', title: 'q2', options, default: 'a' })).body;
    expect(normal).toMatchObject({ auto_resolve_after: 2880, auto_resolve_at: '2026-11-27T12:00:00.000Z' });
    const low = (await call('POST', '/inbox', { type: 'decision', title: 'q3', options, default: 'a', urgency: 'low' }))
      .body;
    expect(low.auto_resolve_after).toBe(1440);
    const urgent = (
      await call('POST', '/inbox', { type: 'question', title: 'q4', options, default: 'a', urgency: 'urgent' })
    ).body;
    expect(urgent).toMatchObject({ auto_resolve_after: null, auto_resolve_at: null });
    // No default → nothing to apply; explicit null → never.
    expect((await call('POST', '/inbox', { type: 'question', title: 'q5', options })).body.auto_resolve_at).toBeNull();
    const never = await call('POST', '/inbox', {
      type: 'question',
      title: 'q6',
      options,
      default: 'a',
      auto_resolve_after: null,
    });
    expect(never.body.auto_resolve_at).toBeNull();
    // Proposals default to never; the project layer can change it.
    const proposalDefault = await call('POST', '/inbox', { type: 'proposal', title: 'p', options, default: 'a' });
    expect(proposalDefault.body.auto_resolve_at).toBeNull();
    expect(
      (
        await call('PATCH', '/projects/sync-music/config', {
          inbox: { auto_resolve_minutes: { proposal: { normal: 60 } } },
        })
      ).status,
    ).toBe(200);
    const proposal = (
      await call('POST', '/inbox', { type: 'proposal', title: 'p2', options, default: 'a', project_id: project.id })
    ).body;
    expect(proposal.auto_resolve_at).toBe('2026-11-25T13:00:00.000Z');
  });

  it('rejects auto_resolve_after without a default and on gated approvals', async () => {
    const noDefault = await call('POST', '/inbox', { type: 'question', title: 'q', options, auto_resolve_after: 5 });
    expect(noDefault.status).toBe(400);
    const gated = await call('POST', '/inbox', {
      type: 'approval',
      title: 'Deploy?',
      gate: 'publish',
      options: [
        { key: 'approve', label: 'Approve' },
        { key: 'reject', label: 'Reject' },
      ],
      default: 'approve',
      auto_resolve_after: 5,
    });
    expect(gated.status).toBe(400);
    expect(JSON.stringify(gated.body)).toMatch(/never auto-resolve/);
    expect((await call('POST', '/inbox', { type: 'question', title: 'q', auto_resolve_after: 0 })).status).toBe(400);
  });

  it('approvals never auto-resolve, even with a default', async () => {
    const item = (
      await call('POST', '/inbox', {
        type: 'approval',
        title: 'Deploy?',
        gate: 'publish',
        options: [
          { key: 'approve', label: 'Approve' },
          { key: 'reject', label: 'Reject' },
        ],
        default: 'approve',
      })
    ).body;
    expect(item.auto_resolve_at).toBeNull();
    clock += 365 * 24 * 60 * MIN;
    expect(sweep()).toBe(0);
    expect((await getItem(item.id)).status).toBe('open');
  });
});

describe('expiry', () => {
  it('applies the default as auto after the period and unblocks the linked task', async () => {
    const dev = runToken();
    const t = await blockedTask(dev);
    const asked = (
      await call(
        'POST',
        '/inbox',
        {
          type: 'question',
          title: 'Conflict policy?',
          options,
          default: 'a',
          blocking: true,
          task_ids: [t.key],
          auto_resolve_after: 60,
        },
        dev,
      )
    ).body;
    expect((await getTask(t.key)).status).toBe('blocked');

    clock += 59 * MIN;
    expect(sweep()).toBe(0);
    expect((await getTask(t.key)).status).toBe('blocked');

    clock += MIN;
    expect(sweep()).toBe(1);
    const expired = await getItem(asked.id);
    expect(expired).toMatchObject({ status: 'expired', answer: { option: 'a', text: null, by: 'auto' } });
    expect((await getTask(t.key)).status).toBe('ready');
    // Listed for review, not swept twice.
    expect((await call<{ items: InboxItem[] }>('GET', '/inbox?status=expired')).body.items.map((i) => i.id)).toEqual([
      asked.id,
    ]);
    expect(sweep()).toBe(0);
    const events = mdb.repos.events.list({ type: 'inbox.answered' } as never) as { summary: string }[];
    expect(events.some((e) => /auto-resolved default/.test(e.summary))).toBe(true);
  });

  it('an answer before the deadline wins; the sweep skips answered items', async () => {
    const item = (
      await call('POST', '/inbox', { type: 'question', title: 'q', options, default: 'a', auto_resolve_after: 10 })
    ).body;
    await call('POST', `/inbox/${item.id}/answer`, { option: 'b' });
    clock += 60 * MIN;
    expect(sweep()).toBe(0);
    expect((await getItem(item.id)).answer?.by).toBe('owner');
  });

  it('review: confirming resolves the item, another answer creates a Revisit assumption task', async () => {
    const mk = async (title: string) =>
      (
        await call('POST', '/inbox', {
          type: 'question',
          title,
          options,
          default: 'a',
          auto_resolve_after: 5,
          project_id: project.id,
        })
      ).body;
    const confirm = await mk('confirm me');
    const differ = await mk('differ');
    clock += 5 * MIN;
    expect(sweep()).toBe(2);

    const ok = await call('POST', `/inbox/${confirm.id}/answer`, { option: 'a' });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('resolved');

    const other = await call('POST', `/inbox/${differ.id}/answer`, { option: 'b', text: 'ask me' });
    expect(other.body).toMatchObject({ status: 'answered', answer: { option: 'b', by: 'owner' } });
    const tasks = (await call<{ items: Task[] }>('GET', '/projects/sync-music/tasks')).body.items;
    expect(tasks.map((t) => t.title)).toEqual(['Revisit assumption: differ']);
    // Resolved items cannot be answered again.
    expect((await call('POST', `/inbox/${confirm.id}/answer`, { option: 'a' })).status).toBe(409);
  });

  it('review of an auto-resolved question: one revisit naming the linked tasks; cancelled work gets a note (VM-1425)', async () => {
    const live = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'live work' })).body;
    const gone = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'gone work' })).body;
    const mk = async (title: string, task: Task) =>
      (
        await call('POST', '/inbox', {
          type: 'question',
          title,
          options,
          default: 'a',
          auto_resolve_after: 5,
          project_id: project.id,
          task_ids: [task.id],
        })
      ).body;
    const used = await mk('used default', live);
    const cancelled = await mk('cancelled work', gone);
    clock += 5 * MIN;
    expect(sweep()).toBe(2);
    mdb.repos.tasks.update(gone.id, { status: 'cancelled' });

    await call('POST', `/inbox/${used.id}/answer`, { option: 'b' });
    const after = await call('POST', `/inbox/${cancelled.id}/answer`, { option: 'b' });
    const revisits = mdb.repos.tasks.list(project.id).filter((t) => t.title.startsWith('Revisit assumption'));
    expect(revisits.map((t) => t.title)).toEqual(['Revisit assumption: used default']);
    expect(revisits[0]!.description).toContain(`Affected tasks: ${live.key}`);
    expect(after.body.thread.map((m) => m.text)).toContain(
      `No revisit task: the linked work is cancelled (${gone.key}).`,
    );
  });

  it('an expired item can be resolved (dismissed) after review', async () => {
    const item = (
      await call('POST', '/inbox', { type: 'question', title: 'q', options, default: 'a', auto_resolve_after: 1 })
    ).body;
    clock += MIN;
    sweep();
    const res = await call('POST', `/inbox/${item.id}/resolve`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('resolved');
  });
});

describe('owner timezone and quiet hours', () => {
  it('quiet hours in the owner timezone pause the countdown when configured', async () => {
    // 12:00 UTC = 21:00 in Tokyo; quiet 22:00-08:00 local = 13:00-23:00 UTC.
    expect(
      (
        await call('PATCH', '/config', {
          schedule: { timezone: 'Asia/Tokyo', quiet_hours: '22:00-08:00' },
          inbox: { pause_in_quiet_hours: true },
        })
      ).status,
    ).toBe(200);
    const item = (
      await call('POST', '/inbox', { type: 'question', title: 'q', options, default: 'a', auto_resolve_after: 120 })
    ).body;
    // 60 min before the quiet hours, 60 after them.
    expect(item.auto_resolve_at).toBe('2026-11-26T00:00:00.000Z');

    // Same in UTC: 12:00 is not quiet, the countdown runs straight through.
    await call('PATCH', '/config', { schedule: { timezone: 'UTC' } });
    const utc = (
      await call('POST', '/inbox', { type: 'question', title: 'q', options, default: 'a', auto_resolve_after: 120 })
    ).body;
    expect(utc.auto_resolve_at).toBe('2026-11-25T14:00:00.000Z');

    // Without the pause flag quiet hours do not matter.
    await call('PATCH', '/config', { schedule: { timezone: 'Asia/Tokyo' }, inbox: { pause_in_quiet_hours: false } });
    const plain = (
      await call('POST', '/inbox', { type: 'question', title: 'q', options, default: 'a', auto_resolve_after: 120 })
    ).body;
    expect(plain.auto_resolve_at).toBe('2026-11-25T14:00:00.000Z');
  });

  it('rejects an unknown timezone', async () => {
    const res = await call('PATCH', '/config', { schedule: { timezone: 'Mars/Olympus' } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/schedule\.timezone/);
  });
});
