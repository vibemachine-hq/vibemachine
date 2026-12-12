// Stale memory (VM-1595): the auto-stale rule, the sweep, the relevant-memory block of run prompts and the migration
// of lane decisions.
import type { Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import type { MemoryInput } from '../db/repositories/memory.js';
import { relevantMemory } from '../runs/context.js';
import { migrateLaneDecisions, sweepStaleMemory } from './stale.js';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
let mdb: MasterDatabase;
let project: Project;

beforeEach(() => {
  mdb = memoryDb(NOW - 3_600_000);
  project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
});
afterEach(() => mdb.close());

const task = (title: string) => mdb.repos.tasks.create({ project_id: project.id, title });
const finish = (id: string, status: 'done' | 'cancelled') => mdb.repos.tasks.update(id, { status });
const decision = (title: string, extra: Partial<MemoryInput> = {}) =>
  mdb.repos.memory.create({ project_id: project.id, kind: 'decision', title, source: 'controller', ...extra });
const sweep = () => sweepStaleMemory({ repos: mdb.repos, now: () => NOW }, project.id);
const lane = (name: string) =>
  mdb.repos.lanes.create({
    project_id: project.id,
    name,
    task_ids: [],
    filter: null,
    owned_paths: [`${name}/**`],
    justification: 'independent paths and tasks',
    created_by: 'controller',
  });
const reload = (id: string) => mdb.repos.memory.get(id)!;

describe('auto-stale rule (VM-1595)', () => {
  it('a decision linked only to done/cancelled tasks goes stale; one linked to an open task stays', () => {
    const a = task('a');
    const b = task('b');
    const c = task('c');
    const both = decision('Use SQLite', { task_ids: [a.id, b.id] });
    const open = decision('Keep the cache', { task_ids: [a.id, c.id] });
    const free = decision('No task links');
    const fact = mdb.repos.memory.create({
      project_id: project.id,
      kind: 'fact',
      title: 'A fact about a',
      source: 'agent',
      task_ids: [a.id],
    });
    finish(a.id, 'done');
    expect(sweep()).toEqual([]); // b is still open
    finish(b.id, 'cancelled');
    expect(sweep().map((m) => m.id)).toEqual([both.id]);
    expect(reload(both.id)).toMatchObject({
      stale_at: new Date(NOW).toISOString(),
      stale_reason: expect.stringContaining('linked tasks finished'),
    });
    expect(reload(open.id).stale_at).toBeNull(); // c is open
    expect(reload(free.id).stale_at).toBeNull();
    expect(reload(fact.id).stale_at).toBeNull(); // task links stale decisions only
    // A memory.updated event per change when there is a bus; the sweep is idempotent.
    expect(sweep()).toEqual([]);
  });

  it('a decision about a lane goes stale when the lane closes, also while its tasks are open', () => {
    const l = lane('web');
    const t = task('t');
    const m = decision('Web lane owns packages/web', { lane_id: l.id, task_ids: [t.id] });
    finish(t.id, 'done');
    expect(sweep()).toEqual([]); // the lane is open: it stays
    mdb.repos.lanes.update(l.id, { status: 'closed' });
    expect(sweep().map((x) => x.id)).toEqual([m.id]);
    expect(reload(m.id).stale_reason).toBe(`lane ${l.key} closed`);
  });

  it('an expiry (a time or a task) stales any kind; keep, superseded and the state never go stale', () => {
    const t = task('release');
    const past = decision('Release v0.5.0 re-tagged', { until: new Date(NOW - 1).toISOString() });
    const future = decision('Freeze until Monday', { until: new Date(NOW + 60_000).toISOString() });
    const note = mdb.repos.memory.create({
      project_id: project.id,
      kind: 'note',
      title: 'Until the release is out',
      source: 'owner',
      until_task_id: t.id,
    });
    const kept = decision('Durable', { task_ids: [t.id], keep: true });
    const state = mdb.repos.memory.create({
      project_id: project.id,
      kind: 'state',
      title: 'Project state',
      source: 'owner',
      until: new Date(NOW - 1).toISOString(),
    });
    expect(sweep().map((m) => m.id)).toEqual([past.id]);
    finish(t.id, 'done');
    expect(sweep().map((m) => m.id)).toEqual([note.id]);
    expect(reload(note.id).stale_reason).toBe(`expiry task ${t.key} done`);
    for (const id of [future.id, kept.id, state.id]) expect(reload(id).stale_at).toBeNull();
  });

  it('stale entries are not in the relevant-memory block of a run prompt; current ones are', () => {
    const open = task('open');
    const gone = task('gone');
    const current = decision('Linked to an open task', { task_ids: [open.id] });
    const stale = decision('Linked to a cancelled task', { task_ids: [gone.id] });
    finish(gone.id, 'cancelled');
    sweep();
    // What the dispatcher hands the prompt: current entries (current_only), then the relevance pick.
    const candidates = mdb.repos.memory.list(project.id, { current_only: true });
    expect(candidates.map((m) => m.id)).toEqual([current.id]);
    const picked = relevantMemory(mdb.repos.memory.list(project.id), mdb.repos.tasks.get(open.id)!);
    expect(picked.map((m) => m.id)).toContain(current.id);
    expect(picked.map((m) => m.id)).not.toContain(stale.id);
  });
});

describe('lane decision migration (VM-1595)', () => {
  it('links lane decisions to their lane, stales those of closed lanes and unlinked ones; deletes nothing', () => {
    const openLane = lane('open');
    const closedLane = lane('closed');
    const ofOpen = decision(`Lane ${openLane.key} opened: open`, { tags: ['lane'] });
    const ofClosed = decision(`Lane ${closedLane.key} opened: closed`, { tags: ['lane'] });
    const round = decision('Lanes round 3: W, X, Y', { tags: ['lane'] });
    const orphan = decision('Lane Q opened: gone', { tags: ['lane'] });
    const other = decision('Lanes are capped at 5', { tags: ['lane'] }); // not a lane-opened decision
    mdb.repos.lanes.update(openLane.id, { decision_id: ofOpen.id });
    mdb.repos.lanes.update(closedLane.id, { decision_id: ofClosed.id, status: 'closed' });
    const before = mdb.repos.memory.list(project.id).length;

    expect(migrateLaneDecisions(mdb.repos, () => NOW)).toEqual({ linked: 2, stale: 3 });
    expect(reload(ofOpen.id)).toMatchObject({ lane_id: openLane.id, stale_at: null });
    expect(reload(ofClosed.id)).toMatchObject({
      lane_id: closedLane.id,
      stale_reason: `lane ${closedLane.key} closed`,
    });
    for (const id of [round.id, orphan.id]) {
      expect(reload(id).stale_reason).toBe('lane decision: kept in the lane history (VM-1595)');
    }
    expect(reload(other.id).stale_at).toBeNull();
    expect(mdb.repos.memory.list(project.id)).toHaveLength(before);
    // Idempotent; the open lane's decision goes stale once the lane closes.
    expect(migrateLaneDecisions(mdb.repos, () => NOW)).toEqual({ linked: 0, stale: 0 });
    mdb.repos.lanes.update(openLane.id, { status: 'closed' });
    expect(sweep().map((m) => m.id)).toEqual([ofOpen.id]);
  });
});
