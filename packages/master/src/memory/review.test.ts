// Facts expire unless kept (VM-1764): condition phrases set the expiry task, unconfirmed facts age out after
// `memory.fact_review_days`, a confirmation restarts the clock, and the weekly review notice lists the facts due.
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { MemoryReviewNotices, memoryReviewKey } from './review.js';
import { MemoryService } from './service.js';
import { conditionTaskKeys } from './stale.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const RUN = { kind: 'run', actor: 'run:r1', runId: 'r1', mode: 'dev' } as const;
const CONTROLLER = { kind: 'controller', actor: 'controller' } as const;

let mdb: MasterDatabase;
let project: Project;
let now: number;
let memory: MemoryService;

beforeEach(() => {
  now = T0;
  // Entries are stamped by the database clock: it follows the test's clock (ms steps keep ids ordered).
  let step = 0;
  mdb = createMasterDatabase({ path: ':memory:', clock: () => now + (step++ % 1000), template: true });
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  memory = new MemoryService({ db: mdb, now: () => now });
});
afterEach(() => mdb.close());

const fact = (title: string, extra: { body?: string; until?: string; keep?: boolean } = {}) =>
  memory.create(project, { kind: 'fact', title, ...extra }, RUN);
const reload = (id: string) => mdb.repos.memory.get(id)!;
const setDays = (days: number | null) =>
  mdb.repos.projects.update(project.id, { config_overrides: { memory: { fact_review_days: days } } } as never);

describe('condition phrases set the expiry task (VM-1764)', () => {
  it('finds the task in the three phrasings, in text order, once', () => {
    expect(conditionTaskKeys('Runs cannot git fetch on prod until VM-237 is deployed')).toEqual(['VM-237']);
    expect(conditionTaskKeys("Docker in runs: docker run -d hangs on nodes before VM-109's proxy fix")).toEqual([
      'VM-109',
    ]);
    expect(conditionTaskKeys('Research tasks that file tasks need allow_tasks once VM-225 is on prod')).toEqual([
      'VM-225',
    ]);
    expect(conditionTaskKeys('until task vm-5, then once VM-6 and till VM-5 again')).toEqual(['VM-5', 'VM-6']);
    expect(conditionTaskKeys('fixed in VM-7; since VM-8; VM-9 until noon')).toEqual([]);
  });

  it('a fact naming an open task expires with it; done tasks, other kinds and explicit expiries are left alone', () => {
    const open = mdb.repos.tasks.create({ project_id: project.id, title: 'git fetch proxy' });
    const done = mdb.repos.tasks.create({ project_id: project.id, title: 'old fix' });
    mdb.repos.tasks.update(done.id, { status: 'done' });
    const a = fact(`Runs cannot git fetch on prod until ${open.key} is deployed`);
    expect(a.until_task_id).toBe(open.id);
    const b = fact('Docker hangs', { body: `docker run -d hangs before ${open.key}'s proxy fix` });
    expect(b.until_task_id).toBe(open.id);
    expect(fact(`Works once ${done.key} is on prod`).until_task_id).toBeNull();
    expect(fact(`Kept until ${open.key}`, { keep: true }).until_task_id).toBeNull();
    expect(fact(`Explicit until ${open.key}`, { until: '2027-01-31' })).toMatchObject({ until_task_id: null });
    const note = memory.create(project, { kind: 'note', title: `Note until ${open.key}` }, RUN);
    expect(note.until_task_id).toBeNull();
    // It goes stale with the task.
    mdb.repos.tasks.update(open.id, { status: 'done' });
    memory.sweep(project.id);
    expect(reload(a.id).stale_reason).toBe(`expiry task ${open.key} done`);
  });
});

describe('unconfirmed facts age out (VM-1764)', () => {
  it('a fact goes stale after memory.fact_review_days (30 by default); decisions, kept and expiring facts do not', () => {
    const plain = fact('Node steamdeck has 16 GB');
    const kept = fact('The repo is public', { keep: true });
    const expiring = fact('Promo ends', { until: '2027-06-30' });
    const decision = memory.create(project, { kind: 'decision', title: 'Use SQLite' }, CONTROLLER);
    now = T0 + 29 * DAY;
    expect(memory.sweep(project.id)).toEqual([]);
    now = T0 + 30 * DAY + 1000;
    expect(memory.sweep(project.id).map((m) => m.id)).toEqual([plain.id]);
    expect(reload(plain.id).stale_reason).toBe('not confirmed for 30 days');
    for (const m of [kept, expiring, decision]) expect(reload(m.id).stale_at).toBeNull();
  });

  it('confirming restarts the clock and makes an aged-out fact current again; the setting changes the age', () => {
    const f = fact('CI runs on GitHub Actions');
    now = T0 + 20 * DAY;
    expect(memory.confirm(reload(f.id), RUN).reviewed_at).toBe(new Date(now).toISOString());
    now = T0 + 45 * DAY;
    expect(memory.sweep(project.id)).toEqual([]); // 25 days since the confirmation
    now = T0 + 51 * DAY;
    expect(memory.sweep(project.id).map((m) => m.id)).toEqual([f.id]);
    const back = memory.confirm(reload(f.id), CONTROLLER);
    expect(back).toMatchObject({ stale_at: null, stale_reason: null, reviewed_at: new Date(now).toISOString() });
    // Stale for another reason, superseded: no confirmation.
    const hand = memory.update(back, { stale: true }, CONTROLLER);
    expect(() => memory.confirm(hand, RUN)).toThrow(/stale \(marked stale by hand\)/);
    setDays(null);
    const g = fact('Never ages now');
    now += 400 * DAY;
    expect(memory.sweep(project.id).map((m) => m.id)).not.toContain(g.id);
    setDays(7);
    expect(memory.sweep(project.id).map((m) => m.id)).toEqual([g.id]);
  });

  it('the review queue lists facts due within 7 days, soonest first', () => {
    const old = fact('Older fact');
    now = T0 + 5 * DAY;
    const newer = fact('Newer fact');
    now = T0 + 20 * DAY;
    expect(memory.dueForReview(project.id)).toEqual([]);
    now = T0 + 24 * DAY;
    expect(memory.dueForReview(project.id).map((m) => m.id)).toEqual([old.id]);
    now = T0 + 29 * DAY;
    expect(memory.reviewQueue(project.id)).toEqual([
      {
        memory: expect.objectContaining({ id: old.id }),
        due_at: new Date(Date.parse(old.created_at) + 30 * DAY).toISOString(),
      },
      { memory: expect.objectContaining({ id: newer.id }), due_at: expect.any(String) },
    ]);
    expect(memory.list(project, { review: true }).map((r) => [r.memory.id, r.rank])).toEqual([
      [old.id, 0],
      [newer.id, 1],
    ]);
    memory.confirm(reload(old.id), RUN);
    expect(memory.dueForReview(project.id).map((m) => m.id)).toEqual([newer.id]);
  });
});

describe('weekly review notice (VM-1764)', () => {
  it('one notice per project per week while facts are due, none when nothing is', () => {
    const notices = new MemoryReviewNotices({
      repos: mdb.repos,
      memory,
      now: () => now,
      uiUrl: () => 'https://vm.example.com/',
    });
    const f = fact('Prod runs v0.5.1');
    expect(notices.tick()).toEqual([]); // nothing due yet
    now = T0 + 25 * DAY;
    const [item] = notices.tick();
    expect(item).toMatchObject({
      project_id: project.id,
      type: 'notice',
      dedup_key: memoryReviewKey(project.id),
      title: 'Memory review: 1 fact goes stale within 7 days unless confirmed',
    });
    expect(item!.context).toContain(`- Prod runs v0.5.1 (${f.id}, in 5 d)`);
    expect(item!.context).toContain('vibem memory confirm <id>');
    expect(item!.context).toContain('https://vm.example.com/projects/demo/memory?review=1');
    now = T0 + 29 * DAY;
    expect(notices.tick()).toEqual([]); // a week has not passed
    now = T0 + 33 * DAY;
    expect(notices.tick()).toEqual([]); // the fact went stale meanwhile: nothing left to review
    expect(reload(f.id).stale_reason).toBe('not confirmed for 30 days');
    fact('Another fact');
    now = T0 + 33 * DAY + 25 * DAY;
    expect(notices.tick()).toHaveLength(1);
  });
});
