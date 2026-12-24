// Memory retention (VM-1926): the newest N controller summaries stay current, retired entries are deleted after
// `memory.retired_delete_days` (logged as `memory.pruned`), and the one-shot prune with its dry run.
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMasterDatabase, type MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { gcRunner } from '../jobs/gc.js';
import { memoryRetentionSweep } from './retention.js';
import { MemoryService } from './service.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const SYSTEM = { kind: 'controller', actor: 'system' } as const;
const OWNER = { kind: 'owner', actor: 'owner' } as const;

let mdb: MasterDatabase;
let project: Project;
let now: number;
let memory: MemoryService;
let bus: EventBus;

beforeEach(() => {
  now = T0;
  let step = 0;
  mdb = createMasterDatabase({ path: ':memory:', clock: () => now + (step++ % 1000), template: true });
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  bus = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  memory = new MemoryService({ db: mdb, now: () => now, events: bus });
});
afterEach(() => mdb.close());

const summary = (i: number, tags = ['controller', 'refresh']) =>
  memory.create(
    project,
    { kind: 'run_summary', title: `controller summary ${i}`, tags: [`run:x${i}`, ...tags] },
    SYSTEM,
  );
/** Activity log rows of a type, oldest first. */
const logged = (type: string) =>
  mdb.repos.events
    .list({ limit: 500 })
    .filter((e) => e.type === type)
    .reverse();
const reload = (id: string) => mdb.repos.memory.get(id);
const setMemory = (memoryConfig: object) =>
  mdb.repos.projects.update(project.id, { config_overrides: { memory: memoryConfig } } as never);
const sweep = () =>
  memoryRetentionSweep({ repos: mdb.repos, now: () => now, events: bus }, (fn) => mdb.transaction(fn));

describe('controller summaries (VM-1926)', () => {
  it('only the newest N per project stay current; older ones go stale; other summaries are not counted', () => {
    setMemory({ controller_summaries: 3 });
    const made = [1, 2, 3, 4, 5].map((i) => {
      now += 60_000;
      return summary(i);
    });
    const chat = memory.create(project, { kind: 'run_summary', title: 'chat', tags: ['workshop'] }, SYSTEM);
    const current = mdb.repos.memory.list(project.id, { kind: 'run_summary', current_only: true });
    expect(current.map((m) => m.title)).toEqual([
      'chat',
      'controller summary 5',
      'controller summary 4',
      'controller summary 3',
    ]);
    expect(reload(made[0]!.id)?.stale_reason).toBe('older than the newest 3 controller summaries');
    expect(reload(made[1]!.id)?.stale_at).not.toBeNull();
    expect(reload(chat.id)?.stale_at).toBeNull();
    // A lower setting applies on the next sweep (list or the daily gc), a higher one does not revive.
    setMemory({ controller_summaries: 1 });
    expect(sweep().retired).toBe(2);
    expect(mdb.repos.memory.list(project.id, { kind: 'run_summary', current_only: true }).map((m) => m.title)).toEqual([
      'chat',
      'controller summary 5',
    ]);
    setMemory({ controller_summaries: 10 });
    expect(sweep().retired).toBe(0);
    expect(logged('memory.updated').length).toBe(4);
  });

  it('defaults to 10', () => {
    for (let i = 0; i < 12; i++) {
      now += 1000;
      summary(i);
    }
    expect(mdb.repos.memory.list(project.id, { kind: 'run_summary', current_only: true })).toHaveLength(10);
  });
});

describe('retired entries are deleted after memory.retired_delete_days (VM-1926)', () => {
  it('deletes superseded and stale entries retired long enough ago, logs it, keeps current ones', async () => {
    const old = memory.create(project, { kind: 'decision', title: 'Use REST' }, OWNER);
    const kept = memory.create(project, { kind: 'decision', title: 'Keep the queue in SQLite' }, OWNER);
    const stale = memory.create(project, { kind: 'fact', title: 'Prod runs v0.4' }, OWNER);
    memory.update(stale, { stale: true }, OWNER);
    now += 10 * DAY;
    const v2 = memory.create(project, { kind: 'decision', title: 'Use gRPC', supersedes: old.id }, OWNER);
    // 85 days after: the stale fact (stale since day 0) is not yet 90 days retired.
    now = T0 + 85 * DAY;
    expect(sweep().deleted).toBe(0);
    // 91 days: the fact goes; the superseded decision was retired on day 10, so it stays until day 100.
    now = T0 + 91 * DAY;
    expect(sweep().deleted).toBe(1);
    expect(reload(stale.id)).toBeUndefined();
    expect(reload(old.id)).toBeDefined();
    now = T0 + 101 * DAY;
    // Through the daily gc job.
    const out = (await gcRunner(
      mdb.repos,
      () => now,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => sweep(),
    )({ progress: () => {}, log: () => {}, signal: new AbortController().signal } as never)) as { memory: object };
    expect(out.memory).toEqual({ retired: 0, deleted: 1 });
    expect(reload(old.id)).toBeUndefined();
    expect(reload(v2.id)?.superseded_by).toBeNull();
    expect(reload(kept.id)).toBeDefined();
    const pruned = logged('memory.pruned');
    expect(pruned).toHaveLength(2);
    expect(pruned[0]).toMatchObject({
      project_id: project.id,
      actor: 'system',
      summary: '1 memory entry deleted (retired over 90 days ago)',
      data: { count: 1, kinds: { fact: 1 }, entries: [{ id: stale.id, kind: 'fact', title: 'Prod runs v0.4' }] },
    });
  });

  it('empty setting keeps them; an entry superseded by a deleted one stays retired', () => {
    setMemory({ retired_delete_days: null });
    const a = memory.create(project, { kind: 'decision', title: 'A' }, OWNER);
    const b = memory.create(project, { kind: 'decision', title: 'B' }, OWNER);
    memory.update(b, { stale: true }, OWNER);
    // PATCH lets an entry point at an older one: A superseded by the stale B.
    memory.update(reload(a.id)!, { superseded_by: b.id }, OWNER);
    now += 200 * DAY;
    expect(sweep().deleted).toBe(0);
    setMemory({ retired_delete_days: 90 });
    // B (stale since day 0) goes; A was superseded by B on day 0 too: both go.
    expect(sweep().deleted).toBe(2);
    const c = memory.create(project, { kind: 'decision', title: 'C' }, OWNER);
    const d = memory.create(project, { kind: 'decision', title: 'D' }, OWNER);
    memory.update(d, { stale: true }, OWNER);
    memory.update(reload(c.id)!, { superseded_by: d.id }, OWNER);
    // D went stale 100 days ago, but C was superseded by D only now: D goes, C stays — and stays
    // retired (the foreign key clears its superseded_by, so it is marked stale instead of turning current again).
    mdb.repos.memory.update(d.id, { stale_at: new Date(now - 100 * DAY).toISOString() });
    expect(sweep().deleted).toBe(1);
    expect(reload(d.id)).toBeUndefined();
    expect(reload(c.id)).toMatchObject({ superseded_by: null, stale_reason: 'its newer entry was deleted' });
    expect(mdb.repos.memory.list(project.id, { current_only: true })).toEqual([]);
  });
});

describe('an entry superseded by an old one (VM-2387)', () => {
  const add = (title: string) => memory.create(project, { kind: 'decision', title, keep: true }, OWNER);

  it.each(['supersede', 'PATCH superseded_by'])('stays retired_delete_days from the day it was retired (%s)', (how) => {
    const kept = add('Money is stored as integer cents');
    now += 60 * DAY;
    const twin = add('Store money as cents');
    now += 40 * DAY;
    if (how === 'supersede') memory.supersede(kept, [twin.id], OWNER);
    else memory.update(twin, { superseded_by: kept.id }, OWNER);
    now += 89 * DAY;
    expect(sweep().deleted).toBe(0);
    now += 2 * DAY;
    expect(sweep().deleted).toBe(1);
    expect(reload(twin.id)).toBeUndefined();
    expect(reload(kept.id)).toBeDefined();
  });

  it('another replacement keeps the date; a cleared or deleted one starts it anew', () => {
    const [a, b, c] = [add('A'), add('B'), add('C')];
    const day = () => reload(a.id)!.superseded_at?.slice(0, 10) ?? null;
    const at = () => new Date(now).toISOString().slice(0, 10);
    memory.update(a, { superseded_by: b.id }, OWNER);
    const first = at();
    expect(day()).toBe(first);
    now += 10 * DAY;
    memory.update(reload(a.id)!, { superseded_by: c.id }, OWNER);
    expect(day()).toBe(first);
    memory.update(reload(a.id)!, { superseded_by: null }, OWNER);
    expect(day()).toBeNull();
    memory.update(reload(a.id)!, { superseded_by: b.id }, OWNER);
    expect(day()).toBe(at());
    mdb.repos.memory.delete(b.id); // the foreign key clears superseded_by
    now += 10 * DAY;
    memory.update(reload(a.id)!, { superseded_by: c.id }, OWNER);
    expect(day()).toBe(at());
  });
});

describe('prune (VM-1926)', () => {
  it('a dry run lists, the real one deletes in one go with one event; the current state is never selected', () => {
    for (let i = 0; i < 4; i++) {
      now += DAY;
      memory.create(project, { kind: 'note', title: `note ${i}` }, OWNER);
    }
    const retiredNote = memory.create(project, { kind: 'note', title: 'retired note' }, OWNER);
    memory.update(retiredNote, { stale: true }, OWNER);
    memory.putState(project, 'v1', OWNER);
    memory.putState(project, 'v2', OWNER);
    now += 3 * DAY;
    const dry = memory.prune(project, { kind: 'note', older_than_days: 4 }, OWNER);
    expect(dry).toMatchObject({ dry_run: true, count: 2 });
    expect(dry.items.map((i) => i.title)).toEqual(['note 1', 'note 0']);
    expect(mdb.repos.memory.list(project.id, { kind: 'note' })).toHaveLength(5);
    expect(memory.prune(project, { kind: 'note', stale: true }, OWNER).items).toEqual([
      expect.objectContaining({ title: 'retired note', retired: true }),
    ]);
    const state = memory.prune(project, { kind: 'state' }, OWNER);
    expect(state.items.map((i) => i.retired)).toEqual([true]);
    const real = memory.prune(project, { kind: 'note', older_than_days: 4, dry_run: false }, OWNER);
    expect(real).toMatchObject({ dry_run: false, count: 2 });
    expect(mdb.repos.memory.list(project.id, { kind: 'note' }).map((m) => m.title)).toEqual([
      'retired note',
      'note 3',
      'note 2',
    ]);
    const ev = logged('memory.pruned');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      actor: 'owner',
      summary: '2 memory entries deleted (prune of note entries, older than 4 days)',
      data: { count: 2, kinds: { note: 2 } },
    });
    expect(memory.state(project).body).toBe('v2');
  });
});
