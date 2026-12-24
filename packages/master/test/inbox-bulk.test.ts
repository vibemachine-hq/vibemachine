// Bulk inbox actions (task VM-933): `POST /inbox/bulk` applies one action to many items with per-item results and
// an audit trail; gated approvals and owner checks are never approved in bulk, only resolved with a reason.
import type { ActivityEvent, InboxBulkResult, InboxItem, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
let other: Project;
let projectNumber = 0;

beforeAll(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
beforeEach(() => {
  const suffix = ++projectNumber;
  project = mdb.repos.projects.create({ slug: `shop-${suffix}`, name: 'Shop' });
  other = mdb.repos.projects.create({ slug: `blog-${suffix}`, name: 'Blog' });
});
afterAll(async () => {
  await app.close();
  mdb.close();
});

async function call<T>(method: 'GET' | 'POST', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const bulk = (body: object, bearer = owner) => call<InboxBulkResult>('POST', '/inbox/bulk', body, bearer);
const getItem = async (id: string) => (await call<InboxItem>('GET', `/inbox/${id}`)).body;

const YES_NO = [
  { key: 'a', label: 'Yes' },
  { key: 'b', label: 'No' },
];
const create = (input: Parameters<MasterDatabase['repos']['inbox']['create']>[0]) => mdb.repos.inbox.create(input);
const assumption = (p = project) =>
  create({
    project_id: p.id,
    type: 'assumption',
    title: 'Used WAL mode',
    options: [
      { key: 'ok', label: 'OK' },
      { key: 'change', label: 'Change' },
    ],
    default_option: 'ok',
    urgency: 'low',
  });
const health = () => create({ project_id: project.id, type: 'health', title: 'Mirror failing', dedup_key: 'm:1' });
const question = (extra: object = {}) =>
  create({ project_id: project.id, type: 'question', title: 'Which DB?', options: YES_NO, ...extra });
const approval = () =>
  create({
    project_id: project.id,
    type: 'approval',
    title: 'Deploy to prod?',
    gate: 'publish',
    options: [
      { key: 'approve', label: 'Approve' },
      { key: 'reject', label: 'Reject' },
    ],
    default_option: 'approve',
  });
const ownerCheck = () =>
  create({
    project_id: project.id,
    type: 'owner_task',
    title: 'Check it on the phone',
    options: [
      { key: 'done', label: 'Done' },
      { key: 'failed', label: 'Failed' },
    ],
    default_option: 'done',
  });

describe('POST /inbox/bulk', () => {
  it('acknowledges all assumptions and health items of a project in one call, skipping questions', async () => {
    const a1 = assumption();
    const a2 = assumption();
    const h = health();
    const q = question({ default_option: 'a' });
    const res = await bulk({ action: 'acknowledge', ids: [a1.id, a2.id, h.id, q.id] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ action: 'acknowledge', dry_run: false, applied: 3, skipped: 1, failed: 0 });
    expect(res.body.results.map((r) => [r.id, r.outcome, r.option])).toEqual([
      [a1.id, 'applied', 'ok'],
      [a2.id, 'applied', 'ok'],
      [h.id, 'applied', null],
      [q.id, 'skipped', null],
    ]);
    expect(res.body.results[3]!.message).toMatch(/not information/);
    expect((await getItem(a1.id)).answer).toMatchObject({ option: 'ok', by: 'owner' });
    expect((await getItem(h.id)).answer?.option).toBe('acknowledged');
    expect((await getItem(q.id)).status).toBe('open');
  });

  it('accepts the recommended option, else the default; approvals and owner checks are never accepted', async () => {
    const rec = question({ default_option: 'a', recommended_option: 'b' });
    const def = question({ default_option: 'a' });
    const none = question();
    const decision = create({
      project_id: project.id,
      type: 'decision',
      title: 'Pick a queue',
      options: YES_NO,
      default_option: 'b',
    });
    const gate = approval();
    const check = ownerCheck();
    const proposal = create({
      project_id: project.id,
      type: 'proposal',
      title: 'Idea',
      options: YES_NO,
      default_option: 'a',
    });
    const ids = [rec.id, def.id, none.id, decision.id, gate.id, check.id, proposal.id];
    const res = await bulk({ action: 'accept_recommended', ids });
    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => [r.outcome, r.option])).toEqual([
      ['applied', 'b'],
      ['applied', 'a'],
      ['skipped', null],
      ['applied', 'b'],
      ['skipped', null],
      ['skipped', null],
      ['skipped', null],
    ]);
    expect(res.body.results[4]!.message).toBe('approvals are never accepted in bulk');
    expect(res.body.results[5]!.message).toBe('owner checks are never accepted in bulk');
    expect((await getItem(rec.id)).answer?.option).toBe('b');
    expect((await getItem(gate.id)).status).toBe('open');
    expect((await getItem(check.id)).status).toBe('open');
    // The activity names the bulk channel on each answer.
    const activity = (await call<{ items: ActivityEvent[] }>('GET', `/activity?project=${project.id}&limit=50`)).body
      .items;
    expect(activity.filter((e) => e.type === 'inbox.answered' && e.summary.includes('(via bulk)'))).toHaveLength(3);
  });

  it('resolves gated approvals and owner checks only with a reason, noted in the thread', async () => {
    const gate = approval();
    const check = ownerCheck();
    const q = question();
    const without = await bulk({ action: 'resolve', ids: [gate.id, check.id, q.id] });
    expect(without.body.results.map((r) => r.outcome)).toEqual(['skipped', 'skipped', 'applied']);
    expect((await getItem(gate.id)).status).toBe('open');
    const reason = 'Superseded by the new release plan, not needed any more';
    const withReason = await bulk({ action: 'resolve', ids: [gate.id, check.id, q.id], reason });
    expect(withReason.body.results.map((r) => r.outcome)).toEqual(['applied', 'applied', 'skipped']);
    expect(withReason.body.results[2]!.message).toBe('already resolved');
    const g = await getItem(gate.id);
    expect(g.status).toBe('resolved');
    expect(g.answer).toBeNull();
    expect(g.thread.at(-1)?.text).toBe(`Resolved in bulk by owner: ${reason}`);
  });

  it('reports unknown ids as failed and a dry run changes nothing', async () => {
    const a = assumption();
    const missing = '01M00000000000000000000000';
    const dry = await bulk({ action: 'acknowledge', ids: [a.id, missing], dry_run: true });
    expect(dry.body).toMatchObject({ dry_run: true, applied: 1, failed: 1 });
    expect(dry.body.results[1]).toMatchObject({ id: missing, outcome: 'failed', code: 'not_found', type: null });
    expect((await getItem(a.id)).status).toBe('open');
  });

  it('records one inbox.bulk event with per-item outcomes besides the items own events', async () => {
    const a = assumption();
    const q = question();
    await bulk({ action: 'acknowledge', ids: [a.id, q.id] });
    const activity = (await call<{ items: ActivityEvent[] }>('GET', `/activity?project=${project.id}&limit=50`)).body
      .items;
    const ev = activity.find((e) => e.type === 'inbox.bulk')!;
    expect(ev.summary).toBe('Acknowledge: 1 applied, 1 skipped, 0 failed');
    expect(ev.project_id).toBe(project.id);
    expect((ev.data as { items: { id: string; outcome: string }[] }).items).toEqual([
      expect.objectContaining({ id: a.id, outcome: 'applied' }),
      expect.objectContaining({ id: q.id, outcome: 'skipped' }),
    ]);
    expect(activity.some((e) => e.type === 'inbox.answered' && (e.data as { id?: string }).id === a.id)).toBe(true);
  });

  it('discusses several items together: one request per controller, each thread records it', async () => {
    const q1 = question();
    const q2 = question();
    const q3 = assumption(other);
    const res = await bulk(
      { action: 'discuss', ids: [q1.id, q2.id, q3.id] },
      tokens.create({ scope: 'controller:global' }).secret,
    );
    expect(res.body).toMatchObject({ applied: 3, failed: 0, run_ids: [] });
    expect((await getItem(q1.id)).thread.at(-1)?.text).toBe(
      'Discussion requested with the project controller (together with 1 more item).',
    );
    expect((await getItem(q3.id)).thread.at(-1)?.text).toBe('Discussion requested with the project controller.');
  });

  it('a discuss the controller cannot take fails per item, noted in each thread', async () => {
    const q1 = question();
    const q2 = question();
    const res = await bulk({ action: 'discuss', ids: [q1.id, q2.id] });
    // The test master has no node, so the owner's request cannot reach a controller session.
    expect(res.body).toMatchObject({ applied: 0, failed: 2 });
    expect(res.body.results[0]).toMatchObject({ outcome: 'failed', code: 'conflict' });
    expect((await getItem(q2.id)).thread.at(-1)?.text).toMatch(/^Discussion request failed: /);
  });

  it('a project controller only reaches its own project items', async () => {
    const mine = assumption();
    const theirs = assumption(other);
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    const res = await bulk({ action: 'acknowledge', ids: [mine.id, theirs.id] }, ctl);
    expect(res.status).toBe(200);
    expect(res.body.results.map((r) => r.outcome)).toEqual(['applied', 'failed']);
    expect((await getItem(theirs.id)).status).toBe('open');
  });

  it.each(['acknowledge', 'acknowledge_many'])(
    'a controller denied inbox.%s acknowledges no health item in bulk (VM-2350)',
    async (capability) => {
      const deny = (role: string) =>
        mdb.repos.projects.update(project.id, {
          config_overrides: { permissions: { [role]: { inbox: { [capability]: 'deny' } } } },
        } as never);
      for (const [role, scope] of [
        ['project_controller', `controller:${project.id}`],
        ['global_controller', 'controller:global'],
      ] as const) {
        const ctl = tokens.create({ scope }).secret;
        const h = health();
        const a = assumption();
        deny(role);
        for (const dry_run of [true, false]) {
          const res = await bulk({ action: 'acknowledge', ids: [h.id, a.id], dry_run }, ctl);
          expect(res.body.results.map((r) => [r.outcome, r.code])).toEqual([
            ['failed', 'forbidden'],
            ['applied', null], // answered under inbox.answer
          ]);
          expect(res.body.results[0]!.message).toContain(`inbox.${capability} is denied`);
        }
        expect((await getItem(h.id)).status).toBe('open');
        // The owner is not governed, and without a deny the bulk call stays open to controllers.
        expect((await bulk({ action: 'acknowledge', ids: [h.id] })).body.applied).toBe(1);
        mdb.repos.projects.update(project.id, { config_overrides: {} } as never);
        expect((await bulk({ action: 'acknowledge', ids: [health().id] }, ctl)).body.applied).toBe(1);
      }
    },
  );

  it('validates the body', async () => {
    expect((await bulk({ action: 'approve', ids: [assumption().id] })).status).toBe(400);
    expect((await bulk({ action: 'acknowledge', ids: [] })).status).toBe(400);
  });
});
