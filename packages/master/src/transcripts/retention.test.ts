// Transcript retention (task VM-7): newest N per mode per project, live runs and runs of open tasks kept; older
// transcripts deleted, left-plain ones compressed, provider sessions deleted on their node.
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunMode, RunStatus, TranscriptEntry } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { gcRunner } from '../jobs/gc.js';
import {
  FileTranscriptStore,
  MemoryTranscriptStore,
  TranscriptRetention,
  type ProviderSession,
  type TranscriptStore,
} from './index.js';

let db: MasterDatabase;
let tmp: string;
beforeEach(async () => {
  db = memoryDb();
  tmp = await mkdtemp(join(tmpdir(), 'vibem-retention-'));
});
afterEach(async () => {
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

const entry = (seq: number): TranscriptEntry => ({ seq, at: '2026-11-25T10:00:00.000Z', line: `l${seq}`, events: [] });

function setup(store: TranscriptStore) {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  /** Runs are created oldest first (the clock of the test db moves on with every row). */
  const run = (
    mode: RunMode,
    status: RunStatus = 'succeeded',
    opts: { task_ids?: string[]; project_id?: string; session?: string | null; finalize?: boolean } = {},
  ) => {
    const r = db.repos.runs.create({
      project_id: opts.project_id ?? project.id,
      mode,
      node_id: node.id,
      account_id: null,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status,
      task_ids: opts.task_ids ?? [],
    });
    store.append(r.id, [entry(1), entry(2)]);
    if (opts.finalize !== false && !['queued', 'starting', 'running', 'idle'].includes(status)) store.finalize(r.id);
    return db.repos.runs.update(r.id, {
      transcript_ref: store.ref(r.id),
      session_ref: opts.session === undefined ? `sess-${r.id}` : opts.session,
    })!;
  };
  return { node, project, run };
}

/** Records the prune requests; answers for every session unless `fail` (then throws) or `skip` lists run ids. */
function pruner(opts: { fail?: boolean; skip?: string[] } = {}) {
  const calls: { node: string; sessions: ProviderSession[] }[] = [];
  return {
    calls,
    prune: async (node: string, sessions: readonly ProviderSession[]) => {
      calls.push({ node, sessions: [...sessions] });
      if (opts.fail) throw new Error('node offline');
      return sessions.map((s) => s.run_id).filter((id) => !opts.skip?.includes(id));
    },
  };
}

describe('TranscriptRetention', () => {
  it('keeps the newest N per mode per project plus runs of open tasks and live runs; deletes the rest', async () => {
    const store = new MemoryTranscriptStore();
    const { project, run } = setup(store);
    const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
    const openTask = db.repos.tasks.create({ project_id: project.id, title: 'open', status: 'review' });
    const doneTask = db.repos.tasks.create({ project_id: project.id, title: 'done', status: 'done' });
    // dev, oldest first: d0 (open task), d1 (done task), d2, d3, d4 (the newest two are d3, d4).
    const d0 = run('dev', 'succeeded', { task_ids: [openTask.id] });
    const d1 = run('dev', 'failed', { task_ids: [doneTask.id] });
    const d2 = run('dev', 'lost');
    const d3 = run('dev');
    const d4 = run('dev');
    // Live runs do not count towards N: an old idle chat and a running dev run stay.
    const idleChat = run('chat', 'idle');
    const t0 = run('test');
    const t1 = run('test');
    const t2 = run('test');
    const liveDev = run('dev', 'running');
    // Another project has its own N.
    const o0 = run('dev', 'succeeded', { project_id: other.id });
    const o1 = run('dev', 'succeeded', { project_id: other.id });

    const sessions = pruner();
    const retention = new TranscriptRetention({ repos: db.repos, store, sessions });
    const result = await retention.gc(2);

    const has = (r: { id: string }) => store.lastSeq(r.id) > 0;
    expect([d0, d3, d4, liveDev, idleChat, t1, t2, o0, o1].filter(has)).toHaveLength(9);
    expect([d1, d2, t0].filter(has)).toHaveLength(0);
    for (const r of [d1, d2, t0]) {
      expect(db.repos.runs.get(r.id)).toMatchObject({ transcript_ref: null, session_ref: null });
    }
    expect(db.repos.runs.get(d0.id)!.transcript_ref).not.toBeNull();
    expect(result).toEqual({
      removed: 3,
      kept_for_open_tasks: 1,
      compressed: 0,
      sessions_pruned: 3,
      sessions_pending: 0,
    });
    // One request per node with the provider sessions of the deleted runs.
    expect(sessions.calls).toHaveLength(1);
    expect(sessions.calls[0]!.sessions.map((s) => s.run_id).sort()).toEqual([d1.id, d2.id, t0.id].sort());
    expect(sessions.calls[0]!.sessions[0]).toMatchObject({ provider: 'claude', account_id: null });

    // A second pass changes nothing; once the open task is done its run goes too.
    expect(await retention.gc(2)).toMatchObject({ removed: 0, sessions_pruned: 0 });
    expect(sessions.calls).toHaveLength(1);
    db.repos.tasks.update(openTask.id, { status: 'done' });
    expect(await retention.gc(2)).toMatchObject({ removed: 1, kept_for_open_tasks: 0, sessions_pruned: 1 });
    expect(has(d0)).toBe(false);
  });

  it('keeps all with null and with N above the count, but compresses finished transcripts left plain', async () => {
    const store = new FileTranscriptStore(join(tmp, 'transcripts'));
    const { run } = setup(store);
    const plain = run('dev', 'succeeded', { finalize: false });
    const live = run('dev', 'running');
    const retention = new TranscriptRetention({ repos: db.repos, store });
    expect(existsSync(join(tmp, 'transcripts', `${plain.id}.jsonl`))).toBe(true);
    expect(await retention.gc(null)).toMatchObject({ removed: 0, compressed: 1 });
    expect(existsSync(join(tmp, 'transcripts', `${plain.id}.jsonl`))).toBe(false);
    expect(existsSync(join(tmp, 'transcripts', `${plain.id}.jsonl.gz`))).toBe(true);
    expect(store.read(plain.id, 0, 10)).toHaveLength(2);
    // A live run's file stays plain (the node still appends).
    expect(existsSync(join(tmp, 'transcripts', `${live.id}.jsonl`))).toBe(true);
    expect(await retention.gc(5)).toMatchObject({ removed: 0, compressed: 0 });
  });

  it('deletes the files of pruned runs from disk', async () => {
    const store = new FileTranscriptStore(join(tmp, 'transcripts'));
    const { run } = setup(store);
    const old = run('dev');
    run('dev');
    await new TranscriptRetention({ repos: db.repos, store }).gc(1);
    expect(existsSync(join(tmp, 'transcripts', `${old.id}.jsonl.gz`))).toBe(false);
    expect(store.read(old.id, 0, 10)).toEqual([]);
  });

  it('keeps the session reference until the node deleted it, and asks again on the next pass', async () => {
    const store = new MemoryTranscriptStore();
    const { run } = setup(store);
    const a = run('dev');
    const b = run('dev');
    const noSession = run('dev', 'succeeded', { session: null });
    run('dev');
    const offline = pruner({ fail: true });
    const r1 = await new TranscriptRetention({ repos: db.repos, store, sessions: offline }).gc(1);
    expect(r1).toMatchObject({ removed: 3, sessions_pruned: 0, sessions_pending: 2 });
    expect(offline.calls[0]!.sessions.map((s) => s.run_id).sort()).toEqual([a.id, b.id].sort());
    expect(db.repos.runs.get(a.id)!.session_ref).toBe(`sess-${a.id}`);
    expect(db.repos.runs.get(noSession.id)!.transcript_ref).toBeNull();

    const partly = pruner({ skip: [b.id] });
    const r2 = await new TranscriptRetention({ repos: db.repos, store, sessions: partly }).gc(1);
    expect(r2).toMatchObject({ removed: 0, sessions_pruned: 1, sessions_pending: 1 });
    expect(partly.calls[0]!.sessions.map((s) => s.session_id).sort()).toEqual([`sess-${a.id}`, `sess-${b.id}`].sort());
    expect(db.repos.runs.get(a.id)!.session_ref).toBeNull();
    expect(db.repos.runs.get(b.id)!.session_ref).toBe(`sess-${b.id}`);
  });
});

describe('gc job: transcripts', () => {
  it('applies transcripts.keep_per_mode from the global config and reports the result', async () => {
    const store = new MemoryTranscriptStore();
    const { run } = setup(store);
    const old = run('dev');
    run('dev');
    db.repos.config.put({ transcripts: { keep_per_mode: 1 } });
    const retention = new TranscriptRetention({ repos: db.repos, store });
    const logs: string[] = [];
    const out = await gcRunner(
      db.repos,
      Date.now,
      undefined,
      () => retention,
    )({
      progress: () => {},
      log: (l: string) => logs.push(l),
      signal: new AbortController().signal,
    } as never);
    expect(out).toMatchObject({ transcripts: { removed: 1, sessions_pending: 1 } });
    expect(store.lastSeq(old.id)).toBe(0);
    expect(logs.some((l) => l.startsWith('transcripts (keep 1 per mode per project): removed 1'))).toBe(true);
  });

  it('keeps every transcript by default when there are fewer than 100', async () => {
    const store = new MemoryTranscriptStore();
    const { run } = setup(store);
    const runs = [run('dev'), run('dev'), run('test')];
    const out = await gcRunner(
      db.repos,
      Date.now,
      undefined,
      () => new TranscriptRetention({ repos: db.repos, store }),
    )({
      progress: () => {},
      log: () => {},
      signal: new AbortController().signal,
    } as never);
    expect(out).toMatchObject({ transcripts: { removed: 0 } });
    expect(runs.every((r) => store.lastSeq(r.id) === 2)).toBe(true);
  });
});
