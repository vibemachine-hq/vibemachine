// Inbox items that name other inbox items (task VM-1074): live status of the named items on every read, items a run
// creates that ask the owner to answer an answered item are refused with the answer, and owner checks list the
// acceptance criteria of cancelled subtasks as dropped with the cancel reason.
import type { InboxItem, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { idsIn, refLine } from '../src/inbox/refs.js';
import { memoryDb } from './db.js';

/** Run evidence every owner check carries (task VM-1662). */
const EV = { verified_in: 'docker', evidence: 'run log: Tests 3 passed', left_for_owner: 'real Pi' } as const;

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;

beforeEach(async () => {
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
async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string } } };
}

const question = (title: string, context = '') => ({
  project_id: project.id,
  type: 'question',
  title,
  context,
  options: [
    { key: 'a', label: 'Vault secret per environment' },
    { key: 'b', label: 'One shared secret' },
  ],
  default: 'a',
});

async function answered(): Promise<InboxItem> {
  const q = await call<InboxItem>('POST', '/inbox', question('Which signing secret?'));
  expect(q.status, JSON.stringify(q.body)).toBe(201);
  const a = await call('POST', `/inbox/${q.body.id}/answer`, { option: 'b' });
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return mdb.repos.inbox.get(q.body.id) as InboxItem;
}

describe('inbox items naming other inbox items (task VM-1074)', () => {
  it('ids in text: full ids and ≥ 10-character prefixes cut with an ellipsis, each once', () => {
    const id = '01M96CYM1QX3V5B7N9P2R4T6W8';
    expect(idsIn(`see ${id}, again ${id}; and 01M96K1DCQ… and 01M96K1DCQZZ... and 01M9 short…`)).toEqual([
      { ref: id, full: true, at: 4 },
      { ref: '01M96K1DCQ', full: false, at: expect.any(Number) },
      { ref: '01M96K1DCQZZ', full: false, at: expect.any(Number) },
    ]);
  });

  it('every read carries the live status of the items a run’s item names; it follows later answers', async () => {
    const done = await answered();
    const open = (await call<InboxItem>('POST', '/inbox', question('Which region?'))).body;
    const dev = runToken('dev');
    const ctx = `Decided in ${done.id} (see there). The region is still open: ${open.id.slice(0, 12)}…`;
    const mine = await call<InboxItem>('POST', '/inbox', question('Which retry policy?', ctx), dev);
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    const shown = (await call<InboxItem>('GET', `/inbox/${mine.body.id}`)).body;
    expect(shown.refs).toEqual([
      {
        id: done.id,
        title: 'Which signing secret?',
        type: 'question',
        status: 'answered',
        answer: 'b (One shared secret)',
        answered_by: 'owner',
        answered_at: done.answer!.at,
      },
      expect.objectContaining({ id: open.id, status: 'open', answer: null, answered_by: null }),
    ]);
    expect(refLine(shown.refs![0]!)).toMatch(
      new RegExp(
        `^${done.id}: answered b \\(One shared secret\\) by owner \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d — "Which signing secret\\?"$`,
      ),
    );
    // Live: the open one gets answered, the next read says so (list and item alike).
    await call('POST', `/inbox/${open.id}/answer`, { option: 'a' });
    const list = (await call<{ items: InboxItem[] }>('GET', `/inbox?project=${project.slug}&status=open`)).body;
    const row = list.items.find((i) => i.id === mine.body.id)!;
    const now = mdb.repos.inbox.get(open.id) as InboxItem;
    expect(now.status).not.toBe('open');
    expect(row.refs?.map((r) => [r.id, r.status, r.answer])).toEqual([
      [done.id, 'answered', 'b (One shared secret)'],
      [open.id, now.status, 'a (Vault secret per environment)'],
    ]);
    // Items naming nothing carry no refs.
    expect((await call<InboxItem>('GET', `/inbox/${done.id}`)).body.refs).toBeUndefined();
  });

  it('a run asking the owner to answer an answered item is refused with the answer; the owner is not', async () => {
    const done = await answered();
    const dev = runToken('dev');
    const ask = question(
      'AC1 still open',
      `AC1 was cancelled pending your inbox answer ${done.id.slice(0, 10)}… Answer that inbox item, then VM-1 can go on.`,
    );
    const refused = await call<{ error: { code: string; message: string; details: object } }>(
      'POST',
      '/inbox',
      ask,
      dev,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: 'already_answered',
      details: { item: done.id, status: 'answered', answer: 'b (One shared secret)' },
    });
    expect(refused.body.error.message).toContain(`vibem inbox show ${done.id}`);
    // Mentioning it is fine; so is the owner writing whatever they like.
    expect((await call('POST', '/inbox', question('Retry policy?', `Builds on ${done.id}.`), dev)).status).toBe(201);
    expect((await call('POST', '/inbox', ask)).status).toBe(201);
  });

  it('wait-owner: steps asking to answer an answered item are refused; dropped subtask criteria are listed', async () => {
    const done = await answered();
    const parent = (
      await call<Task>('POST', '/projects/sync-music/tasks', { title: 'Webhooks', acceptance: ['works'] })
    ).body;
    const sub = (
      await call<Task>('POST', '/projects/sync-music/tasks', {
        title: 'Signing on the Pi',
        parent_id: parent.id,
        acceptance: ['Signed on the Pi', 'Rotation documented'],
        allow_duplicate: true,
      })
    ).body;
    const kept = (
      await call<Task>('POST', '/projects/sync-music/tasks', {
        title: 'Other part',
        parent_id: parent.id,
        acceptance: ['Still to check'],
        allow_duplicate: true,
      })
    ).body;
    const cancel = await call('POST', `/tasks/${sub.key}/cancel`, { note: 'the owner chose one shared secret' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    mdb.repos.tasks.update(parent.id, { status: 'review' });
    const test = runToken('test');
    const stale = await call(
      'POST',
      `/tasks/${parent.key}/wait-owner`,
      { owner_steps: [{ do: `Please answer ${done.id}.`, look_for: 'it shows', minutes: 1 }], place: 'Pi', ...EV },
      test,
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe('already_answered');
    const res = await call<Task>(
      'POST',
      `/tasks/${parent.key}/wait-owner`,
      { owner_steps: [{ do: 'Open the page on the Pi.', look_for: 'it shows', minutes: 1 }], place: 'Pi', ...EV },
      test,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const item = mdb.repos.inbox.get(res.body.waiting_on!) as InboxItem;
    expect(item.context).toContain(
      [
        '## Dropped with cancelled subtasks (not for the owner)',
        `- ${sub.key}: Signed on the Pi — dropped (the owner chose one shared secret)`,
        `- ${sub.key}: Rotation documented — dropped (the owner chose one shared secret)`,
      ].join('\n'),
    );
    expect(item.context).not.toContain(kept.key);
  });

  it('names items of its own project to a run and a project controller, global ones to the owner (VM-2343)', async () => {
    const plan = mdb.repos.inbox.create({
      project_id: null,
      type: 'question',
      title: 'Which plan?',
      context: 'x',
      options: [{ key: 'a', label: 'Yes' }],
      created_by: 'controller:global',
    } as never);
    expect((await call('POST', `/inbox/${plan.id}/answer`, { option: 'a', text: 'The small one.' })).status).toBe(200);
    const done = await answered();
    const text = (r: { body: unknown }) => JSON.stringify(r.body);
    const global = tokens.create({ scope: 'controller:global' }).secret;
    for (const bearer of [runToken('dev'), tokens.create({ scope: `controller:${project.id}` }).secret]) {
      const made = await call<InboxItem>(
        'POST',
        '/inbox',
        question('Next?', `After ${plan.id} and ${done.id}.`),
        bearer,
      );
      expect(made.status, text(made)).toBe(201);
      const refs = async (reader: string) =>
        (await call<InboxItem>('GET', `/inbox/${made.body.id}`, undefined, reader)).body.refs?.map((r) => r.id);
      expect(await refs(bearer)).toEqual([done.id]);
      expect(await refs(owner)).toEqual([plan.id, done.id]);
      expect(await refs(global)).toEqual([plan.id, done.id]);
      const list = await call('GET', `/inbox?project=${project.slug}`, undefined, bearer);
      expect(list.status).toBe(200);
      expect(text(list)).not.toContain('small one');
      const asked = await call('POST', '/inbox', question('Then?', `Please answer ${plan.id}.`), bearer);
      expect(text(asked)).not.toContain('small one');
    }
    const task = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'Player' })).body;
    mdb.repos.tasks.update(task.id, { status: 'review' });
    const check = await call(
      'POST',
      `/tasks/${task.key}/wait-owner`,
      { owner_steps: [{ do: `Please answer ${plan.id}.`, look_for: 'it shows', minutes: 1 }], place: 'Pi', ...EV },
      runToken('test'),
    );
    expect(text(check)).not.toContain('small one');
    // The global controller reads global items: it is told the answer.
    const told = await call('POST', '/inbox', question('Then?', `Please answer ${plan.id}.`), global);
    expect(told.status).toBe(409);
    expect(text(told)).toContain('small one');
  });
});
