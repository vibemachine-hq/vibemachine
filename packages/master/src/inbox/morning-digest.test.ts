/**
 * The morning digest item (task VM-200), on a fake clock: created by code at the digest time once the quiet hours are
 * over (or when they end with no digest time), with the period's summary; none when nothing happened; one per day; a
 * new digest resolves the previous unread one; 24 h later it resolves itself; its push carries the held notifications
 * and deep-links to it.
 */
import { createECDH, randomBytes } from 'node:crypto';
import type { InboxItem, JsonObject } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { PushService } from '../push/service.js';
import { generateVapidKeys, type PushTransport } from '../push/webpush.js';
import { TaskService } from '../tasks/service.js';
import { InboxService } from './service.js';
import {
  digestKey,
  digestMinute,
  localDay,
  MorningDigest,
  renderMorningDigest,
  type DigestFacts,
} from './morning-digest.js';

let db: MasterDatabase;
let t: number;
let published: { type: string; summary?: string }[];
let announced: InboxItem[];

const at = (iso: string) => (t = Date.parse(iso));

beforeEach(() => {
  at('2026-12-02T12:00:00.000Z');
  db = createMasterDatabase({ path: ':memory:', clock: () => t });
  published = [];
  announced = [];
  db.repos.config.put({
    schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
    notifications: { digest: '08:30' },
  });
});
afterEach(() => db.close());

function digest(announce?: (item: InboxItem) => unknown) {
  return new MorningDigest({
    repos: db.repos,
    events: { publish: (e: { type: string; summary?: string }) => void published.push(e) } as never,
    now: () => t,
    announce: announce ?? ((item) => void announced.push(item)),
  });
}

describe('requests from runs in the digest (VM-3159)', () => {
  it('sums up what the controllers handled; what a controller is on does not wait for the owner', () => {
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const global = db.repos.projects.create({ slug: 'global-controller', name: 'Global controller', internal: true });
    const settled = (project_id: string, title: string, state: 'done' | 'declined' | 'needs_you', note: string) => {
      const e = db.repos.controllerEvents.create({
        project_id,
        kind: 'run_request',
        source: 'dev run 1',
        title,
        text: title,
      });
      db.repos.controllerEvents.update(e.id, { state, note, settled_at: new Date(t).toISOString() });
    };
    settled(p.id, 'Raise SH-9', 'done', 'Now P1.');
    settled(p.id, 'Drop the cache', 'declined', 'Still used.');
    settled(p.id, 'Buy a licence', 'needs_you', 'Pay?');
    settled(global.id, 'Restart node pi', 'done', 'Back.');
    db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Mine' });
    db.repos.inbox.create({
      project_id: p.id,
      type: 'question',
      title: 'Theirs',
      handled_by: `controller:${p.id}`,
    });
    const until = new Date(t + 1000).toISOString();
    const facts = digest().collect('2026-12-01T00:00:00.000Z', until);
    expect(facts.waiting_items.map((l) => l.text)).toEqual(['shop · Mine']);
    const { title, context } = renderMorningDigest(facts, 'yesterday')!;
    expect(title).toContain('3 run requests handled');
    expect(context).toContain('**Requests from runs handled** (2)');
    expect(context).toContain('- [Raise SH-9: Now P1.](/projects/shop/controller)');
    expect(context).toContain('Drop the cache (declined): Still used.');
    expect(context).toContain('### [Global controller](/controller)');
    expect(context).not.toContain('Buy a licence');
  });
});

/** A night with work: a task done, a merge, a conflict, a failed run, a milestone, a node down and back, spend. */
function busyNight() {
  const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  at('2026-12-02T22:00:00.000Z');
  const task = db.repos.tasks.create({ project_id: p.id, title: 'Paging for the orders API' });
  at('2026-12-03T01:00:00.000Z');
  db.repos.tasks.update(task.id, { status: 'done', done_at: new Date(t).toISOString() });
  const blocked = db.repos.tasks.create({ project_id: p.id, title: 'Payment provider keys' });
  db.repos.tasks.update(blocked.id, { status: 'blocked' });
  const ev = (type: string, summary: string, data: JsonObject, extra: { run_id?: string } = {}) =>
    db.repos.events.append({ type, actor: 'system', project_id: p.id, summary, data, ...extra });
  ev('run.merged', 'vibem/run-1 (shop) merged into main', { result: { status: 'merged' } });
  ev('run.merged', 'vibem/run-0 (shop) already in main', { result: { status: 'up_to_date' } });
  ev(
    'run.merge_conflict',
    'vibem/run-2 (shop) conflicts with main: merge task SH-9',
    { result: { status: 'conflict' } },
    {
      run_id: '01RUNCONFLICT0000000000000',
    },
  );
  const run = { id: '01RUNFAILED00000000000000X', project_id: p.id, mode: 'dev', status: 'failed', reason: 'gate red' };
  ev('run.ended', 'dev run failed', { run } as never);
  ev('run.ended', 'chat ended', { run: { ...run, id: '01CHAT', mode: 'chat' } } as never);
  ev('milestone.done', 'milestone M2 done: Checkout', {});
  db.repos.events.append({
    type: 'node.status',
    actor: 'system',
    summary: 'node pi is unreachable (no heartbeat)',
    data: { node_id: 'N1', name: 'pi', status: 'unreachable' },
  });
  at('2026-12-03T02:00:00.000Z');
  db.repos.events.append({
    type: 'node.status',
    actor: 'system',
    summary: 'node pi is back',
    data: { node_id: 'N1', name: 'pi', status: 'ready' },
  });
  db.repos.events.append({
    type: 'node.status',
    actor: 'owner',
    summary: 'node deck uncordoned by owner (was owner)',
    data: { node_id: 'N2', name: 'deck', status: 'ready' },
  });
  db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Redis or memory?' });
  db.repos.usage.add({
    at: new Date(t).toISOString(),
    project_id: p.id,
    provider: 'claude',
    model: 'claude-opus-5-5',
    input: 1,
    output: 1,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    requests: 1,
    cost_usd: 1.25,
    unpriced: 0,
  });
  return p;
}

describe('morning digest item (task VM-200)', () => {
  it('is created at the digest time after the quiet hours with the period summary, once a day', () => {
    busyNight();
    const d = digest();
    at('2026-12-03T07:59:00.000Z'); // quiet
    expect(d.tick()).toBeNull();
    at('2026-12-03T08:10:00.000Z'); // after the quiet hours, before 08:30
    expect(d.tick()).toBeNull();
    at('2026-12-03T08:30:00.000Z');
    const item = d.tick()!;
    expect(item).toMatchObject({
      type: 'digest',
      project_id: null,
      urgency: 'low',
      blocking: false,
      status: 'open',
      default_option: 'read',
      options: [{ key: 'read', label: 'Read' }],
      dedup_key: digestKey('2026-12-03'),
      created_by: 'system',
      auto_resolve_at: '2026-12-04T08:30:00.000Z',
    });
    expect(item.title).toBe(
      'Morning digest: 1 task done · 1 merge · 1 merge problem · 1 run failed · 1 milestone done · 2 system changes · 2 waiting for you',
    );
    const c = item.context;
    expect(c).toContain('since yesterday, Wed 08:30');
    expect(c).toContain('### [Shop](/projects/shop)');
    expect(c).toMatch(
      /\*\*Tasks done\*\* \(1\)\n- \[SHO-\d+ Paging for the orders API\]\(\/projects\/shop\/board\?task=SHO-\d+\)/,
    );
    expect(c).toContain('**Merged** (1)\n- vibem/run-1 (shop) merged into main');
    expect(c).not.toContain('already in main');
    expect(c).toContain(
      '[vibem/run-2 (shop) conflicts with main: merge task SH-9](/projects/shop/runs/01RUNCONFLICT0000000000000)',
    );
    expect(c).toContain('[dev run 00000X failed: gate red](/projects/shop/runs/01RUNFAILED00000000000000X)');
    expect(c).not.toContain('chat');
    expect(c).toContain('milestone M2 done: Checkout');
    expect(c).toContain('### Waiting for you\n\n1 open item: 1 question · [Inbox](/inbox)');
    expect(c).toMatch(/\[shop · Redis or memory\?\]\(\/inbox\?item=/);
    expect(c).toMatch(/\*\*Blocked tasks\*\* \(1\)\n- \[SHO-\d+ Payment provider keys\]/);
    expect(c).toContain('[pi went offline (Thu 01:00)](/nodes/N1)');
    expect(c).toContain('[pi is back (Thu 02:00)](/nodes/N1)');
    expect(c).not.toContain('deck');
    expect(c).toContain('### Spend\n\n$1.25 (claude-opus-5-5 $1.25) · [Usage](/usage)');
    expect(announced.map((i) => i.id)).toEqual([item.id]);
    expect(published.map((e) => e.type)).toEqual(['inbox.created']);
    // Once per day.
    at('2026-12-03T09:00:00.000Z');
    expect(d.tick()).toBeNull();
    expect(digest().tick()).toBeNull(); // a restarted master too
  });

  it('creates none on the day of setup, then from the next day on (VM-1854)', () => {
    at('2026-12-03T08:26:00.000Z'); // setup a few minutes before the digest time
    db.repos.owner.initialize('hash');
    busyNight();
    const d = digest();
    at('2026-12-03T08:30:00.000Z');
    expect(d.tick()).toBeNull();
    at('2026-12-03T23:59:00.000Z');
    expect(d.tick()).toBeNull();
    expect(db.repos.inbox.list({ type: 'digest' })).toEqual([]);
    const p = db.repos.projects.list()[0]!;
    at('2026-12-04T01:00:00.000Z');
    db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Redis or memory?' });
    at('2026-12-04T08:30:00.000Z');
    expect(d.tick()?.dedup_key).toBe(digestKey('2026-12-04'));
  });

  it('creates nothing when nothing happened, and does not keep checking that day', () => {
    db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const d = digest();
    at('2026-12-03T08:30:00.000Z');
    expect(d.tick()).toBeNull();
    // Something later that day does not bring a digest at noon: it goes into tomorrow's.
    const p = db.repos.projects.list()[0]!;
    at('2026-12-03T12:00:00.000Z');
    db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Later question' });
    expect(d.tick()).toBeNull();
    at('2026-12-04T08:30:00.000Z');
    expect(d.tick()?.context).toContain('Later question');
  });

  it('open items alone are not news', () => {
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Old question' });
    at('2026-12-04T08:30:00.000Z');
    expect(digest().tick()).toBeNull();
  });

  it('with no digest time it comes when the quiet hours end; without quiet hours either, never', () => {
    busyNight();
    db.repos.config.put({ schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' }, notifications: { digest: null } });
    const d = digest();
    at('2026-12-03T07:59:00.000Z');
    expect(d.tick()).toBeNull();
    at('2026-12-03T08:00:00.000Z');
    expect(d.tick()?.type).toBe('digest');

    expect(digestMinute(null, null)).toBeNull();
    expect(digestMinute('08:30', null)).toBe(510);
    expect(digestMinute('07:00', '23:00-08:00')).toBe(480); // inside the quiet hours → their end
    expect(digestMinute(null, '01:00-06:30')).toBe(390);
  });

  it('without quiet hours it comes at the digest time; the owner timezone decides the day and the minute', () => {
    busyNight();
    db.repos.config.put({
      schedule: { timezone: 'America/New_York', quiet_hours: null },
      notifications: { digest: '07:00' },
    });
    const d = digest();
    at('2026-12-03T11:59:00.000Z'); // 06:59 in New York
    expect(d.tick()).toBeNull();
    at('2026-12-03T12:00:00.000Z');
    expect(d.tick()?.dedup_key).toBe('digest:2026-12-03');
    expect(localDay(Date.parse('2026-12-03T03:00:00.000Z'), 'America/New_York')).toBe('2026-12-02');
  });

  it('is off with notifications.digest_inbox false', () => {
    busyNight();
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { digest: '08:30', digest_inbox: false },
    });
    at('2026-12-03T08:30:00.000Z');
    expect(digest().tick()).toBeNull();
    expect(db.repos.inbox.list({ type: 'digest' })).toEqual([]);
  });

  it('a new digest resolves the previous unread one and covers the time since it; 24 h later it resolves itself', () => {
    const p = busyNight();
    const d = digest();
    at('2026-12-03T10:00:00.000Z'); // a master that was down at 08:30 catches up
    const first = d.tick()!;
    at('2026-12-03T20:00:00.000Z');
    db.repos.inbox.create({ project_id: p.id, type: 'owner_task', title: 'Check the phone push' });
    at('2026-12-04T08:30:00.000Z');
    const second = d.tick()!;
    expect(second.context).toContain('since the previous digest, Thu 10:00');
    expect(second.context).not.toContain('Paging for the orders API'); // done in the first period
    expect(second.title).toContain('3 waiting for you'); // the question, the owner check, the blocked task
    expect(db.repos.inbox.get(first.id)).toMatchObject({
      status: 'resolved',
      answer: { option: 'read', by: 'auto' },
    });
    expect(db.repos.inbox.get(first.id)!.thread.at(-1)!.text).toBe('A newer digest replaced it.');
    // A read digest stays read.
    at('2026-12-05T08:31:00.000Z');
    d.tick();
    expect(db.repos.inbox.get(second.id)).toMatchObject({ status: 'resolved' });
    expect(db.repos.inbox.get(second.id)!.thread.at(-1)!.text).toBe('Resolved by itself after 24 hours.');
  });

  it("the inbox's auto-resolve reads it after 24 h instead of leaving an expired answer to review", () => {
    busyNight();
    at('2026-12-03T08:30:00.000Z');
    const item = digest().tick()!;
    const inbox = new InboxService({ db, tasks: new TaskService({ db }), now: () => t });
    at('2026-12-04T08:30:00.000Z');
    expect(inbox.expireDue()).toBe(1);
    expect(db.repos.inbox.get(item.id)).toMatchObject({ status: 'resolved', answer: { option: 'read', by: 'auto' } });
  });

  it('counts run requests per project and cause over the last 7 days next to the week before (task VM-888)', () => {
    const p = busyNight();
    const q = (title: string, cause: InboxItem['cause'], iso: string) => {
      at(iso);
      db.repos.inbox.create({ project_id: p.id, type: 'question', title, ...(cause ? { cause } : {}) });
    };
    q('Run request: too old', 'decision', '2026-11-18T10:00:00.000Z'); // > 14 days before the digest
    q('Run request: last week A', 'platform', '2026-11-22T10:00:00.000Z');
    q('Run request: before causes', null, '2026-11-25T10:00:00.000Z');
    q('Run request: cancel', 'missing_right', '2026-11-28T10:00:00.000Z');
    q('Run request: merge', 'missing_right', '2026-12-01T10:00:00.000Z');
    q('Run request: scope', 'decision', '2026-12-02T10:00:00.000Z');
    q('Run request: older one', null, '2026-12-02T11:00:00.000Z');
    q('Not a request', null, '2026-12-02T11:30:00.000Z');
    at('2026-12-03T08:30:00.000Z');
    const facts = digest().collect('2026-12-02T08:30:00.000Z', '2026-12-03T08:30:00.000Z');
    expect(facts.requests).toEqual([
      { slug: 'shop', name: 'Shop', week: { missing_right: 2, decision: 1, unknown: 1 }, previous: 2 },
    ]);
    const c = digest().tick()!.context;
    expect(c).toContain(
      '### Run requests by cause (last 7 days)\n\n- Shop: 4 ([missing right 2](/inbox?project=shop&cause=missing_right), ' +
        '[decision 1](/inbox?project=shop&cause=decision), no cause 1) · the week before: 2',
    );
  });

  it('run requests alone are not news, and a project without any in 14 days has no line (task VM-888)', () => {
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.create({ slug: 'quiet', name: 'Quiet' });
    at('2026-11-20T10:00:00.000Z');
    db.repos.inbox.create({ project_id: p.id, type: 'question', title: 'Run request: x', cause: 'config' });
    at('2026-12-02T09:00:00.000Z');
    expect(digest().collect('2026-12-02T08:00:00.000Z', '2026-12-02T09:00:00.000Z').requests).toEqual([
      { slug: 'shop', name: 'Shop', week: {}, previous: 1 },
    ]);
    at('2026-12-04T08:30:00.000Z');
    expect(digest().tick()).toBeNull();
  });

  it("lists the night's agent decisions in one section with Change, cards or not; they are news on their own (VM-1621, VM-3122)", () => {
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    at('2026-12-02T23:00:00.000Z');
    const quiet = db.repos.inbox.create({ project_id: p.id, type: 'assumption', title: 'Kept the old cache format' });
    db.repos.inbox.update(quiet.id, { status: 'expired', answer: { option: 'ok', text: null, by: 'auto', at: '' } });
    const card = db.repos.inbox.create({ project_id: p.id, type: 'assumption', title: 'Dropped the v1 endpoint' });
    at('2026-12-03T08:30:00.000Z');
    const facts = digest().collect('2026-12-02T08:30:00.000Z', '2026-12-03T08:30:00.000Z');
    expect(facts.projects[0]!.assumptions).toHaveLength(2);
    expect(facts.projects[0]!.assumptions).toEqual(
      expect.arrayContaining([
        {
          text: 'Kept the old cache format',
          url: `/inbox?item=${quiet.id}`,
          change: `/inbox?item=${quiet.id}&answer=change`,
        },
        {
          text: 'Dropped the v1 endpoint',
          url: `/inbox?item=${card.id}`,
          change: `/inbox?item=${card.id}&answer=change`,
        },
      ]),
    );
    expect(facts.new_items).toBe(0);
    const item = digest().tick()!;
    expect(item.title).toBe('Morning digest: 2 agent decisions');
    expect(item.context).toContain('### Agent decisions (confirmed unless you change them)\n\n**Shop** (2)\n- ');
    expect(item.context).toContain(
      `- [Kept the old cache format](/inbox?item=${quiet.id}) · [Change](/inbox?item=${quiet.id}&answer=change)`,
    );
    // No project section without other news.
    expect(item.context).not.toContain('### [Shop]');
  });

  it('lists every decision of a busy day, then links the Archive; an answered one has no Change (VM-3122)', () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const zoo = db.repos.projects.create({ slug: 'zoo', name: 'Zoo' });
    at('2026-12-02T23:00:00.000Z');
    const add = (project_id: string, title: string) => db.repos.inbox.create({ project_id, type: 'assumption', title });
    for (let i = 0; i < 51; i++) add(shop.id, `Choice ${i}`);
    db.repos.inbox.update(add(shop.id, 'Settled').id, { status: 'answered' });
    for (let i = 0; i < 60; i++) add(zoo.id, `Zoo ${i}`);
    at('2026-12-03T08:30:00.000Z');
    const text = digest().tick()!.context;
    expect(text.match(/### Agent decisions/g)).toHaveLength(1);
    expect(text).toContain('**Shop** (52)');
    expect(text.match(/\[Choice \d+\]/g)).toHaveLength(51);
    expect(text).toMatch(/- \[Settled\]\([^)]*\)(\n|$)/);
    expect(text.match(/\[Zoo \d+\]/g)).toHaveLength(48);
    expect(text).toContain('- [12 more in the Archive](/inbox?status=archive&type=assumption&project=zoo)');
  });

  it('renders nothing for an empty period, and long lists end with a count', () => {
    const empty: DigestFacts = {
      since: '',
      until: '',
      projects: [],
      waiting: { question: 3 },
      waiting_items: [],
      blocked_tasks: [],
      accounts: [],
      nodes: [],
      health: [],
      new_items: 0,
      spend: { cost_usd: 0, unpriced: false, by_model: [] },
    };
    expect(renderMorningDigest(empty, 'x')).toBeNull();
    const done = Array.from({ length: 11 }, (_, i) => ({ text: `T-${i} [x] task`, url: `/t/${i}` }));
    const text = renderMorningDigest(
      {
        ...empty,
        projects: [{ slug: 's', name: 'S', done, merged: [], conflicts: [], failed_runs: [], milestones: [] }],
      },
      'x',
    )!;
    expect(text.context).toContain('**Tasks done** (11)');
    expect(text.context).toContain('[T-0 x task](/t/0)');
    expect(text.context).toContain('\n- … and 3 more');
  });
});

describe('the digest push (task VM-200)', () => {
  const keys = () => {
    const e = createECDH('prime256v1');
    e.generateKeys();
    return { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
  };

  function push(sent: { topic: string; body: unknown }[]) {
    const vapid = generateVapidKeys();
    const transport: PushTransport = {
      post: async (_url, headers) => {
        sent.push({ topic: headers.topic ?? '', body: null });
        return { status: 201 };
      },
    };
    const vault = { get: () => ({}), reveal: () => JSON.stringify(vapid), put: () => ({}) };
    return new PushService({ repos: db.repos, vault, transport, now: () => t });
  }

  it('carries the held notifications, links to the item, and leaves nothing for the old digest push', async () => {
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { digest: '08:30', routes: { inbox_question: ['webpush'] } },
    });
    db.repos.pushSubscriptions.create({ endpoint: 'https://push.example/1', keys: keys() });
    busyNight();
    const sent: { topic: string; body: unknown }[] = [];
    const service = push(sent);
    const payloads: unknown[] = [];
    const send = service.send.bind(service);
    service.send = (subs, payload) => {
      payloads.push(payload);
      return send(subs, payload);
    };
    db.repos.pushHeld.add({ kind: 'inbox_question', title: 'Redis or memory?', url: '/inbox?item=X' });
    // The item's own inbox.created event does not push: announceDigest does.
    expect(
      service.payloadFor({ type: 'inbox.created', project_id: null, summary: '', data: { id: 'D', type: 'digest' } }),
    ).toBeNull();
    let pending: Promise<unknown> = Promise.resolve();
    const d = digest((item) => (pending = service.announceDigest(item)));
    at('2026-12-03T08:30:00.000Z');
    const item = d.tick()!;
    expect(await pending).toMatchObject({ sent: 1 });
    expect(payloads).toEqual([
      {
        title: 'While you were away: 1 notification',
        body: '• Redis or memory?',
        url: `/inbox?item=${item.id}`,
        tag: 'vibem-digest',
        urgency: 'normal',
      },
    ]);
    expect(db.repos.pushHeld.list()).toEqual([]);
    expect(await service.tick()).toBeNull();
    expect(sent.map((s) => s.topic)).toEqual(['vibem-digest']);
  });

  it('with nothing held it announces the digest itself (route digest); an empty route sends nothing', async () => {
    db.repos.pushSubscriptions.create({ endpoint: 'https://push.example/1', keys: keys() });
    busyNight();
    const sent: { topic: string; body: unknown }[] = [];
    const service = push(sent);
    at('2026-12-03T08:30:00.000Z');
    let pending: Promise<unknown> = Promise.resolve();
    const item = digest((i) => (pending = service.announceDigest(i))).tick()!;
    expect(await pending).toMatchObject({ sent: 1 });
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
      notifications: { digest: '08:30', routes: { digest: [] } },
    });
    expect(await service.announceDigest(item)).toBeNull();
    expect(sent).toHaveLength(1);
  });
});
