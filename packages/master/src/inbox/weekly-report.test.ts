/**
 * The weekly report per project (task VM-1778), on a fixed clock: due at `notifications.weekly_report` day and time
 * (owner timezone, after the quiet hours), one per active project and week, with done by milestone and UI screenshots,
 * next, stuck and why, spend against the week before and decisions; off globally or per project; none for a project
 * with nothing to say; a new report resolves the previous unread one.
 */
import { createECDH, randomBytes } from 'node:crypto';
import type { InboxItem, Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { PushService } from '../push/service.js';
import { generateVapidKeys, type PushTransport } from '../push/webpush.js';
import { TaskService } from '../tasks/service.js';
import { InboxService } from './service.js';
import {
  localWeekday,
  renderWeeklyReport,
  reportKey,
  spendLine,
  summaryRequest,
  WeeklyReport,
  type ReportFacts,
} from './weekly-report.js';

let db: MasterDatabase;
let t: number;
let announced: InboxItem[];
const at = (iso: string) => (t = Date.parse(iso));
const iso = (s: string) => new Date(Date.parse(s)).toISOString();

beforeEach(() => {
  // Repository timestamps (memory, artifacts) come from the db clock: inside the reported week.
  db = memoryDb(Date.parse('2026-12-10T10:00:00.000Z'));
  announced = [];
  at('2026-12-14T09:00:00.000Z'); // a Monday
  db.repos.config.put({
    schedule: { timezone: 'UTC', quiet_hours: '23:00-08:00' },
    notifications: { weekly_report: { enabled: true, day: 'mon', time: '09:00' } },
  });
});
afterEach(() => db.close());

function reporter() {
  return new WeeklyReport({ repos: db.repos, now: () => t, announce: (i) => void announced.push(i) });
}

function usage(projectId: string, when: string, cost: number) {
  db.repos.usage.add({
    at: iso(when),
    project_id: projectId,
    provider: 'claude',
    model: 'claude-opus-5-5',
    input: 1000,
    output: 500,
    cache_read: 0,
    cache_write: 0,
    reasoning: 0,
    requests: 1,
    cost_usd: cost,
    unpriced: 0,
  });
}

/** A busy week in one project: two milestones, done tasks with a UI shot, ready work, a blocked task, spend, a decision. */
function busyWeek(): Project {
  const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  const m1 = db.repos.milestones.create({ project_id: p.id, key: 'M1', title: 'Checkout' });
  const m2 = db.repos.milestones.create({ project_id: p.id, key: 'M2', title: 'Phone polish' });
  const task = (title: string, patch: Record<string, unknown> = {}) => {
    const x = db.repos.tasks.create({ project_id: p.id, title });
    return db.repos.tasks.update(x.id, patch as never) ?? x;
  };
  const paging = task('Paging for the orders API', {
    status: 'done',
    done_at: iso('2026-12-09T10:00:00Z'),
    milestone_id: m1.id,
  });
  task('Cart badge', { status: 'done', done_at: iso('2026-12-11T10:00:00Z'), milestone_id: m2.id });
  task('Old work', { status: 'done', done_at: iso('2026-12-01T10:00:00Z'), milestone_id: m1.id }); // the week before
  task('Fix the footer', { status: 'done', done_at: iso('2026-12-12T10:00:00Z') });
  task('Open checkout step', { status: 'ready', milestone_id: m1.id, priority: 1 });
  task('Order history', { status: 'in_progress', milestone_id: m2.id, priority: 2 });
  const keys = task('Payment provider keys', { status: 'blocked', milestone_id: m1.id });
  db.repos.inbox.create({
    project_id: p.id,
    type: 'blocked',
    title: 'Needs the payment provider test keys',
    task_ids: [keys.id],
  });
  for (const [name, phase] of [
    ['ui-before-1280-orders.png', 'before'],
    ['ui-after-390-orders.png', 'after'],
    ['ui-after-1280-orders.png', 'after'],
  ] as const) {
    db.repos.artifacts.create({
      project_id: p.id,
      run_id: null,
      task_ids: [paging.id],
      kind: 'screenshot',
      name,
      mime: 'image/png',
      size: 10,
      sha256: phase,
      store_ref: name,
      created_by: 'run:x',
      expires_at: iso('2027-01-01T00:00:00Z'),
    });
  }
  db.repos.memory.create({ project_id: p.id, kind: 'decision', title: 'Orders page pages by 50', source: 'owner' });
  db.repos.memory.create({ project_id: p.id, kind: 'fact', title: 'Not a decision', source: 'agent' });
  usage(p.id, '2026-12-10T12:00:00Z', 12.5);
  usage(p.id, '2026-12-03T12:00:00Z', 10);
  return p;
}

describe('weekly report (task VM-1778)', () => {
  it('is created once per project at the set day and time with every section', () => {
    const p = busyWeek();
    const r = reporter();
    at('2026-12-14T08:59:00.000Z');
    expect(r.tick()).toEqual([]);
    at('2026-12-14T09:00:00.000Z');
    const [item, ...rest] = r.tick();
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      project_id: p.id,
      type: 'report',
      urgency: 'low',
      default_option: 'read',
      dedup_key: reportKey(p.id, '2026-12-14'),
      auto_resolve_at: '2026-12-21T09:00:00.000Z',
    });
    expect(item!.title).toBe('Weekly report: Shop — 3 tasks done · 1 stuck · $12.50');
    const c = item!.context;
    // Done by milestone, the week before left out.
    expect(c).toContain('**M1 Checkout** (1) — 2 of 4 done');
    expect(c).toContain('**M2 Phone polish** (1) — 1 of 2 done');
    expect(c).toContain('**Other tasks** (1)');
    expect(c).toContain('[SHO-1 Paging for the orders API](/projects/shop/board?task=SHO-1)');
    expect(c).not.toContain('Old work');
    // Next: in progress first, then ready; the next open milestone with its progress.
    expect(c.indexOf('Order history (in progress)')).toBeLessThan(c.indexOf('Open checkout step'));
    expect(c).toContain('Milestone: [M1 Checkout: 2 of 4 done]');
    // Stuck and why.
    expect(c).toContain(
      'Payment provider keys](/projects/shop/board?task=SHO-7): Needs the payment provider test keys',
    );
    expect(c).toContain('1 item waits for you');
    // Spend against the week before.
    expect(c).toContain('$12.50 this week, $10.00 the week before (+25 %).');
    // Decisions of the week only.
    expect(c).toMatch(/\[Orders page pages by 50\]\(\/projects\/shop\/memory\?entry=\w+\)/);
    expect(c).not.toContain('Not a decision');
    // One shot per task and screen: the desktop after shot, never the before shot.
    expect(c).toMatch(/### Screenshots\n\n- \[SHO-1 · orders\]\(\/api\/v1\/artifacts\/\w+\/content\)$/);
    expect(c.match(/\/api\/v1\/artifacts\//g)).toHaveLength(1);
    expect(announced.map((i) => i.id)).toEqual([item!.id]);

    at('2026-12-14T10:00:00.000Z');
    expect(r.tick()).toEqual([]);
    // Another master process (no memory of the day) does not create it twice either.
    expect(reporter().tick()).toEqual([]);
  });

  it('follows the day, time and timezone setting', () => {
    busyWeek();
    db.repos.config.put({
      schedule: { timezone: 'Europe/Lisbon', quiet_hours: null },
      notifications: { weekly_report: { enabled: true, day: 'fri', time: '17:30' } },
    });
    const r = reporter();
    at('2026-12-14T17:30:00.000Z'); // a Monday
    expect(r.tick()).toEqual([]);
    at('2026-12-18T17:29:00.000Z'); // Friday, before the time
    expect(r.tick()).toEqual([]);
    at('2026-12-18T17:31:00.000Z');
    expect(r.tick()).toHaveLength(1);
    expect(localWeekday(Date.parse('2026-12-18T23:30:00Z'), 'Asia/Tokyo')).toBe('sat');
  });

  it('waits for the end of the quiet hours', () => {
    busyWeek();
    db.repos.config.put({
      schedule: { timezone: 'UTC', quiet_hours: '22:00-10:00' },
      notifications: { weekly_report: { enabled: true, day: 'mon', time: '09:00' } },
    });
    const r = reporter();
    at('2026-12-14T09:30:00.000Z');
    expect(r.tick()).toEqual([]);
    at('2026-12-14T10:00:00.000Z');
    expect(r.tick()).toHaveLength(1);
  });

  it('is off globally or for one project, and skips inactive projects and ones with nothing to say', () => {
    const p = busyWeek();
    const quiet = db.repos.projects.create({ slug: 'idle', name: 'Idle' });
    const idleTask = db.repos.tasks.create({ project_id: quiet.id, title: 'Someday' });
    db.repos.tasks.update(idleTask.id, { status: 'ready' });
    const paused = db.repos.projects.create({ slug: 'paused', name: 'Paused' });
    db.repos.projects.update(paused.id, { status: 'paused' });
    usage(paused.id, '2026-12-10T12:00:00Z', 3);

    db.repos.config.put({ notifications: { weekly_report: { enabled: false, day: 'mon', time: '09:00' } } });
    expect(reporter().tick()).toEqual([]);

    db.repos.config.put({ notifications: { weekly_report: { enabled: true, day: 'mon', time: '09:00' } } });
    db.repos.projects.update(p.id, { config_overrides: { notifications: { weekly_report: { enabled: false } } } });
    expect(reporter().tick()).toEqual([]);

    db.repos.projects.update(p.id, { config_overrides: {} });
    expect(
      reporter()
        .tick()
        .map((i) => i.project_id),
    ).toEqual([p.id]);
  });

  it("resolves the project's previous unread report", () => {
    const p = busyWeek();
    const r = reporter();
    const [first] = r.tick();
    at('2026-12-21T09:00:00.000Z');
    usage(p.id, '2026-12-16T12:00:00Z', 1);
    const [second] = r.tick();
    expect(second!.id).not.toBe(first!.id);
    expect(db.repos.inbox.get(first!.id)).toMatchObject({
      status: 'resolved',
      answer: { option: 'read', by: 'auto' },
    });
    expect(second!.title).toBe('Weekly report: Shop — nothing done · 1 stuck · $1.00');
    expect(second!.context).toContain('$1.00 this week, $12.50 the week before (−92 %).');
  });
});

describe('report life and push (task VM-1778)', () => {
  it("the inbox's auto-resolve reads it after 7 days instead of leaving an expired answer to review", () => {
    busyWeek();
    const [item] = reporter().tick();
    const inbox = new InboxService({ db, tasks: new TaskService({ db }), now: () => t });
    at('2026-12-20T09:00:00.000Z');
    expect(inbox.expireDue()).toBe(0);
    at('2026-12-21T09:00:00.000Z');
    expect(inbox.expireDue()).toBe(1);
    expect(db.repos.inbox.get(item!.id)).toMatchObject({ status: 'resolved', answer: { option: 'read', by: 'auto' } });
    expect(db.repos.inbox.get(item!.id)!.thread.at(-1)!.text).toBe('Resolved by itself after 7 days.');
  });

  it('pushes a calm notification on the digest route that links to the item; its own created event does not', async () => {
    const e = createECDH('prime256v1');
    e.generateKeys();
    db.repos.pushSubscriptions.create({
      endpoint: 'https://push.example/1',
      keys: { p256dh: e.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    });
    const vapid = generateVapidKeys();
    const topics: string[] = [];
    const transport: PushTransport = {
      post: async (_url, headers) => {
        topics.push(headers.topic ?? '');
        return { status: 201 };
      },
    };
    const vault = { get: () => ({}), reveal: () => JSON.stringify(vapid), put: () => ({}) };
    const service = new PushService({ repos: db.repos, vault, transport, now: () => t });
    const payloads: unknown[] = [];
    const send = service.send.bind(service);
    service.send = (subs, payload) => {
      payloads.push(payload);
      return send(subs, payload);
    };
    expect(
      service.payloadFor({ type: 'inbox.created', project_id: null, summary: '', data: { id: 'R', type: 'report' } }),
    ).toBeNull();
    busyWeek();
    let pending: Promise<unknown> = Promise.resolve();
    const [item] = new WeeklyReport({
      repos: db.repos,
      now: () => t,
      announce: (i) => (pending = service.announceReport(i)),
    }).tick();
    expect(await pending).toMatchObject({ sent: 1 });
    expect(payloads).toEqual([
      {
        title: item!.title,
        body: 'Done, next, stuck, spend and decisions of the week.',
        url: `/inbox?item=${item!.id}`,
        tag: 'report-shop',
        urgency: 'low',
      },
    ]);
    expect(topics).toEqual(['report-shop']);
    db.repos.config.put({ notifications: { routes: { digest: [] } } });
    expect(await service.announceReport(item!)).toBeNull();
    expect(topics).toHaveLength(1);
  });
});

describe('report text (task VM-1778)', () => {
  const facts = (over: Partial<ReportFacts> = {}): ReportFacts => ({
    slug: 's',
    name: 'S',
    since: '',
    until: '',
    done: [],
    shots: [],
    next: [],
    next_milestone: null,
    stuck: [],
    waiting: 0,
    spend: { week: 0, previous: 0, unpriced: false, tokens: 0, previous_tokens: 0 },
    decisions: [],
    ...over,
  });

  it('says nothing when nothing happened, even with work waiting', () => {
    expect(renderWeeklyReport(facts({ next: [{ text: 'SH-1 x', url: null }] }), 'period')).toBeNull();
  });

  it('names empty sections in plain words', () => {
    const r = renderWeeklyReport(facts({ stuck: [{ text: 'SH-2 y', url: null, why: 'waits on SH-1' }] }), 'Mon 7 Dec');
    expect(r?.context).toContain('No task was finished this week.');
    expect(r?.context).toContain('No task is ready or in progress.');
    expect(r?.context).toContain('- SH-2 y: waits on SH-1');
    expect(r?.context).toContain('No new decisions.');
    expect(r?.context).not.toContain('### Screenshots');
  });

  it('shows tokens when usage has no price', () => {
    expect(spendLine({ week: 0, previous: 0, unpriced: true, tokens: 1500, previous_tokens: 2_400_000 })).toBe(
      '2k tokens (the week before: 2.4M); no known price.',
    );
    expect(spendLine({ week: 5, previous: 0, unpriced: false, tokens: 0, previous_tokens: 0 })).toBe(
      '$5.00 this week, $0.00 the week before.',
    );
  });
});

describe('controller summary (task VM-1939)', () => {
  type Call = { project: string; item: string; message: string };
  const flush = () => new Promise((r) => setImmediate(r));
  function summarizing(result: () => Promise<{ sent: boolean; reason?: string }>) {
    const calls: Call[] = [];
    const errors: string[] = [];
    const r = new WeeklyReport({
      repos: db.repos,
      now: () => t,
      summarize: (project, item, message) => {
        calls.push({ project: project.slug, item: item.id, message });
        return result();
      },
      onSummaryError: (project, reason) => void errors.push(`${project.slug}: ${reason}`),
    });
    return { r, calls, errors };
  }

  it('is off by default: no controller message', async () => {
    busyWeek();
    const { r, calls } = summarizing(async () => ({ sent: true }));
    expect(r.tick()).toHaveLength(1);
    await flush();
    expect(calls).toEqual([]);
  });

  it('sends the new report to the project controller once, with how to add the sentences', async () => {
    const p = busyWeek();
    db.repos.config.put({
      notifications: { weekly_report: { enabled: true, day: 'mon', time: '09:00', summary: 'controller' } },
    });
    const { r, calls, errors } = summarizing(async () => ({ sent: true }));
    const [item] = r.tick();
    expect(r.tick()).toEqual([]);
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ project: 'shop', item: item!.id });
    expect(calls[0]!.message).toContain(`vibem inbox say ${item!.id} "<your sentences>"`);
    expect(calls[0]!.message).toContain('two or three plain sentences');
    expect(calls[0]!.message).toContain(item!.context);
    expect(errors).toEqual([]);

    // A project layer turns it off for its project.
    at('2026-12-21T09:00:00.000Z');
    usage(p.id, '2026-12-16T12:00:00Z', 1);
    db.repos.projects.update(p.id, { config_overrides: { notifications: { weekly_report: { summary: 'off' } } } });
    expect(r.tick()).toHaveLength(1);
    await flush();
    expect(calls).toHaveLength(1);
  });

  it('a project layer turns it on for its project only', async () => {
    const p = busyWeek();
    db.repos.projects.update(p.id, {
      config_overrides: { notifications: { weekly_report: { summary: 'controller' } } },
    });
    const { r, calls } = summarizing(async () => ({ sent: true }));
    r.tick();
    await flush();
    expect(calls.map((c) => c.project)).toEqual(['shop']);
  });

  it('a skipped or failed request leaves the report as it is and is only logged', async () => {
    busyWeek();
    db.repos.config.put({
      notifications: { weekly_report: { enabled: true, day: 'mon', time: '09:00', summary: 'controller' } },
    });
    const skipped = summarizing(async () => ({ sent: false, reason: 'account a is at its usage limit' }));
    const [item] = skipped.r.tick();
    await flush();
    expect(skipped.errors).toEqual(['shop: account a is at its usage limit']);
    expect(db.repos.inbox.get(item!.id)).toMatchObject({ status: 'open', thread: [] });

    const failed = summarizing(async () => {
      throw new Error('node offline');
    });
    at('2026-12-21T09:00:00.000Z');
    usage(db.repos.projects.list()[0]!.id, '2026-12-16T12:00:00Z', 1);
    expect(failed.r.tick()).toHaveLength(1);
    await flush();
    expect(failed.errors).toEqual(['shop: node offline']);
  });

  it('clips a very long report in the message', () => {
    const msg = summaryRequest({ id: 'i1', title: 'Weekly report: S', context: 'x'.repeat(20_000) });
    expect(msg.length).toBeLessThan(13_500);
    expect(msg.endsWith('…')).toBe(true);
  });
});
