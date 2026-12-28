// Statement reuse behind drizzle and the ingest's SQL work (VM-3081).
import Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { MemoryTranscriptStore, TranscriptService } from '../transcripts/index.js';
import { UsageService } from '../usage/index.js';
import { projects } from './schema.js';
import { reusingClient } from './statements.js';

describe('reusingClient', () => {
  let sqlite: Database.Database;
  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b')");
  });
  afterEach(() => sqlite.close());

  it('compiles a text once, starts each use with object rows and drops the oldest beyond the limit', () => {
    const client = reusingClient(sqlite, 2);
    const text = 'SELECT v FROM t WHERE id = ?';
    const first = client.prepare(text);
    expect(first.raw().get(1)).toEqual(['a']);
    expect(client.prepare(text)).toBe(first);
    expect(client.prepare(text).get(2)).toEqual({ v: 'b' });
    client.prepare('SELECT 1');
    client.prepare('SELECT 2');
    expect(client.prepare(text)).not.toBe(first);
  });

  it('gives a second statement while the first one is being read', () => {
    const client = reusingClient(sqlite);
    const seen: unknown[] = [];
    for (const row of client.prepare('SELECT id FROM t ORDER BY id').iterate()) {
      seen.push(row, client.prepare('SELECT id FROM t ORDER BY id').all().length);
    }
    expect(seen).toEqual([{ id: 1 }, 2, { id: 2 }, 2]);
  });

  it('serves drizzle: builder and plain SQL reads, a changed table, a rolled back transaction', () => {
    const db = drizzle({ client: reusingClient(sqlite) });
    const all = () => db.all(sql`SELECT * FROM t ORDER BY id`);
    expect(all()).toEqual([
      { id: 1, v: 'a' },
      { id: 2, v: 'b' },
    ]);
    sqlite.exec('ALTER TABLE t ADD COLUMN w INTEGER DEFAULT 7');
    expect(all()[0]).toEqual({ id: 1, v: 'a', w: 7 });
    expect(() =>
      db.transaction((tx) => {
        tx.run(sql`DELETE FROM t`);
        throw new Error('no');
      }),
    ).toThrow('no');
    expect(all()).toHaveLength(2);
  });
});

it('a query built again on the master database compiles nothing', () => {
  const db = memoryDb();
  const p = db.repos.projects.create({ slug: 'p', name: 'P' });
  const read = () => db.db.select().from(projects).where(eq(projects.id, p.id)).get()?.slug;
  read();
  const prepare = vi.spyOn(db.sqlite, 'prepare');
  // The spy replaces `prepare`, which starts the kept statements anew: one compile, then none.
  expect([read(), read(), read()]).toEqual(['p', 'p', 'p']);
  expect(prepare).toHaveBeenCalledTimes(1);
  db.close();
});

it('ingesting a usage report compiles no statement once the first ones went through', () => {
  const db = memoryDb();
  const node = db.repos.nodes.create({ name: 'n', arch: 'x64' });
  const project = db.repos.projects.create({ slug: 'p', name: 'P' });
  const account = db.repos.accounts.create({ provider: 'claude', name: 'a', kind: 'api_key' });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: node.id,
    account_id: account.id,
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    status: 'running',
  });
  const svc = new TranscriptService({
    repos: db.repos,
    store: new MemoryTranscriptStore(),
    usage: new UsageService({ repos: db.repos }),
  });
  const send = (seq: number) =>
    svc.ingest(node.id, run.id, [
      {
        seq,
        at: '2026-12-28T10:00:00.000Z',
        line: '',
        events: [
          { kind: 'text', text: `step ${seq}` },
          { kind: 'usage_live', id: `m${seq}`, usage: { input: 10, output: 1, cache_read: 0, cache_write: 0 } },
        ] as never,
      },
    ]);
  const prepare = vi.spyOn(db.sqlite, 'prepare');
  send(1);
  send(2);
  const warm = prepare.mock.calls.length;
  for (let seq = 3; seq <= 12; seq++) send(seq);
  expect(prepare.mock.calls.length).toBe(warm);
  expect(db.repos.runs.get(run.id)?.usage).toMatchObject({ input: 120, output: 12, requests: 12 });
  const [hour] = db.sqlite.prepare('SELECT input, output, requests FROM run_usage').all();
  expect(hour).toEqual({ input: 120, output: 12, requests: 12 });
  const [minute] = db.sqlite.prepare('SELECT input, requests, unpriced FROM usage_buckets').all();
  expect(minute).toEqual({ input: 120, requests: 12, unpriced: 0 });
  db.close();
});

it('finds the last context window of an account and model in the index alone', () => {
  const db = memoryDb();
  const plan = db.sqlite
    .prepare(
      'EXPLAIN QUERY PLAN SELECT context_window FROM runs WHERE account_id = ? AND model = ? AND context_window IS NOT NULL ORDER BY created_at DESC LIMIT 1',
    )
    .all('a', 'm') as { detail: string }[];
  expect(plan.map((r) => r.detail).join()).toMatch(/COVERING INDEX runs_account_window_idx/);
  db.close();
});

it("reads when tasks entered review from those tasks' events, not from every task change", () => {
  const db = memoryDb();
  const prepare = vi.spyOn(db.sqlite, 'prepare');
  db.repos.cycleStats.reviewEnteredAt(['a', 'b']);
  const text = prepare.mock.calls.map(([q]) => q).find((q) => q.includes('FROM events'))!;
  const plan = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all('a', 'b') as { detail: string }[];
  expect(plan.map((r) => r.detail).join()).toMatch(/events_task_idx/);
  db.close();
});

it("counts a cycle and lists a project's active runs through their indexes (VM-3081)", () => {
  const db = memoryDb();
  const plan = (query: string) =>
    (db.sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all('p', 'x') as { detail: string }[])
      .map((r) => r.detail)
      .join();
  expect(plan('SELECT status, count(*) FROM tasks WHERE project_id = ? AND cycle_seq = ? GROUP BY status')).toMatch(
    /tasks_project_cycle_idx/,
  );
  expect(plan('SELECT id FROM runs WHERE project_id = ? AND status = ?')).toMatch(/runs_project_status_idx/);
  db.close();
});
