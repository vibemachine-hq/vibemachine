import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { OutboxDispatcher } from '../events/outbox.js';
import { gcRunner } from './gc.js';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const DAY_MS = 24 * 3600_000;

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

/** Inserts `n` events `daysAgo` days old; returns their seqs. */
function seed(n: number, daysAgo: number): number[] {
  const ts = new Date(NOW - daysAgo * DAY_MS).toISOString();
  const insert = mdb.sqlite.prepare(
    `INSERT INTO events (id, ts, type, actor, data) VALUES (?, ?, 'task.updated', 'owner', '{}') RETURNING seq`,
  );
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push((insert.get(`e-${daysAgo}-${i}-${Math.random()}`, ts) as { seq: number }).seq);
  return out;
}

async function gc(batch?: number) {
  const log: string[] = [];
  const result = await gcRunner(
    mdb.repos,
    () => NOW,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    batch,
  )({ progress: () => {}, log: (l: string) => void log.push(l), signal: new AbortController().signal } as never);
  return { result: result as Record<string, unknown>, log };
}

describe('gc: activity log retention (VM-1505)', () => {
  it('deletes events older than the default 180 days in batches, each its own statement', async () => {
    seed(7, 200);
    const kept = [...seed(1, 179), ...seed(2, 1)];
    const spy = vi.spyOn(mdb.repos.events, 'deleteBefore');
    const { result, log } = await gc(3);
    expect(result.events_purged).toBe(7);
    // 3 + 3 + 1: the short batch ends it.
    expect(spy.mock.calls.map(([, limit]) => limit)).toEqual([3, 3, 3]);
    expect(spy.mock.results.map((r) => r.value)).toEqual([3, 3, 1]);
    expect(spy.mock.calls[0]?.[0]).toBe(new Date(NOW - 180 * DAY_MS).toISOString());
    expect(mdb.repos.events.list({ order: 'asc' }).map((e) => e.seq)).toEqual(kept);
    expect(log).toContain('activity log entries older than 180 days removed: 7');
  });

  it('follows activity.retention_days and keeps everything with null', async () => {
    seed(2, 40);
    seed(1, 10);
    mdb.repos.config.put({ activity: { retention_days: 30 } });
    expect((await gc()).result.events_purged).toBe(2);
    expect(mdb.repos.events.list()).toHaveLength(1);
    seed(3, 400);
    mdb.repos.config.put({ activity: { retention_days: null } });
    const { result } = await gc();
    expect(result.events_purged).toBeUndefined();
    expect(mdb.repos.events.list()).toHaveLength(4);
  });

  it('keeps the messages of a session with its transcript, and the opening message of a chat (VM-2695)', async () => {
    const project = mdb.repos.projects.create({ slug: 'gc-chat', name: 'GC' });
    const run = (mode: 'chat' | 'controller', transcript_ref: string | null) => {
      const r = mdb.repos.runs.create({ project_id: project.id, mode, provider: 'claude', model: 'm', effort: 'low' });
      if (transcript_ref) mdb.repos.runs.update(r.id, { transcript_ref });
      return r.id;
    };
    const add = (run_id: string | null, type: string, data: object) =>
      mdb.repos.events.append({ type, actor: 'owner', run_id, data: data as never }).seq;
    const kept: number[] = [];
    const withTranscript = run('controller', 'transcripts/a');
    kept.push(add(withTranscript, 'run.input', { text: 'a', started: true }));
    kept.push(add(withTranscript, 'run.input.delivered', { input_id: 'i' }));
    add(withTranscript, 'run.started', {});
    const bareChat = run('chat', null);
    kept.push(add(bareChat, 'run.input', { text: 'Why?', started: true }));
    add(bareChat, 'run.input', { text: 'follow-up' });
    const bareController = run('controller', null);
    add(bareController, 'run.input', { text: 'b', started: true });
    add(null, 'run.input', { text: 'no run', started: true });
    add('01NOSUCHRUN0000000000000000', 'run.input', { text: 'deleted run', started: true });
    mdb.sqlite.prepare('UPDATE events SET ts = ?').run(new Date(NOW - 200 * DAY_MS).toISOString());
    expect((await gc(2)).result.events_purged).toBe(5);
    expect(mdb.repos.events.list({ order: 'asc' }).map((e) => e.seq)).toEqual(kept);
    expect(mdb.repos.events.openingText(bareChat, 200)).toBe('Why?');
    // Without a limit the same rows stay.
    expect(mdb.repos.events.deleteBefore(new Date(NOW).toISOString())).toBe(0);
  });

  it('outbox consumers behind the oldest kept event continue after it; a resume behind it is a gap', async () => {
    const old = seed(3, 200);
    const fresh = seed(2, 1);
    const bus = new EventBus({ repos: mdb.repos, now: () => NOW });
    const outbox = new OutboxDispatcher({ repos: mdb.repos, bus });
    const seen: number[] = [];
    outbox.register({ name: 'test', from: 'start', handle: (_e, row) => void seen.push(row.seq) });
    mdb.repos.outboxCursors.set('test', old[0]!);
    expect(bus.pruned(old[0]!)).toBe(false);
    await gc();
    expect(bus.pruned(old[0]!)).toBe(true);
    expect(bus.pruned(old[2]!)).toBe(false);
    expect(bus.pruned(0)).toBe(false);
    outbox.start();
    await outbox.idle();
    expect(seen).toEqual(fresh);
    expect(mdb.repos.outboxCursors.get('test')).toBe(fresh[1]);
    await outbox.stop();
  });
});
