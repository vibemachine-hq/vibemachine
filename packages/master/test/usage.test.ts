// Normalised usage (task 157): Claude and Codex fixture transcripts produce identical-shape usage, 1-minute buckets
// aggregate per project/account/provider/model, run.usage accumulates, cost is estimated when not reported.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import type { ProviderAdapter, Run, UsageReport } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

const fixtures = join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures');
const lines = (provider: string, name: string) =>
  readFileSync(join(fixtures, provider, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean);

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let clock: number;
beforeEach(async () => {
  db = memoryDb();
  clock = Date.parse('2026-11-25T12:00:00Z');
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    now: () => clock,
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

function setup() {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const mk = (provider: 'claude' | 'codex', model: string) =>
    db.repos.runs.create({ project_id: project.id, mode: 'dev', node_id: node.id, provider, model, effort: 'low' });
  return { node, project, mk };
}

/** Feeds a fixture through the adapter into the master like the node would, with one entry per line at `at`. */
/** Marks the session line as the node does for the first one of a CLI process (VM-2329). */
const newProcess = (adapter: ProviderAdapter): Pick<ProviderAdapter, 'parse'> => ({
  parse: (line) => adapter.parse(line).map((e) => (e.kind === 'session' ? { ...e, newProcess: true } : e)),
});

function feed(nodeId: string, run: Run, adapter: Pick<ProviderAdapter, 'parse'>, raw: string[], at: string, from = 1) {
  app.transcripts!.ingest(
    nodeId,
    run.id,
    raw.map((line, i) => ({ seq: from + i, at, line, events: adapter.parse(line) as never })),
  );
}

const get = async (url: string) => {
  const res = await app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${owner}` } });
  return { status: res.statusCode, body: res.json() as UsageReport };
};

describe('normalised usage (task 157)', () => {
  it('claude and codex transcripts give the same usage shape on the run and in the buckets', async () => {
    const { node, mk } = setup();
    const claude = mk('claude', 'haiku');
    const codex = mk('codex', 'gpt-5.5');
    feed(node.id, claude, new ClaudeCodeAdapter(), lines('claude', 'tool-call'), '2026-11-25T11:30:10.000Z');
    feed(node.id, codex, new CodexAdapter(), lines('codex', 'tool-call'), '2026-11-25T11:30:40.000Z');
    const keys = (o: object) => Object.keys(o).sort();
    const cu = db.repos.runs.get(claude.id)!.usage;
    const xu = db.repos.runs.get(codex.id)!.usage;
    expect(cu).toEqual({
      input: 4,
      output: 73,
      cache_read: 30345,
      cache_write: 6777,
      reasoning: 0,
      requests: 2,
      cost_usd: 0.00169575,
      cost_unknown: false,
    });
    // Codex reports no cost and gpt-5.5 is not in the price table: no estimate, the cost is unknown (task 223).
    expect(xu).toEqual({
      input: 2306,
      output: 187,
      cache_read: 11904,
      cache_write: 0,
      reasoning: 64,
      requests: 1,
      cost_usd: 0,
      cost_unknown: true,
      // What is counted of the thread, for its next running total (VM-2252; Codex only).
      thread: {
        id: '019a8c3e-5b21-7f40-9c11-2d3e4f5a6b70',
        input: 2306,
        output: 187,
        cache_read: 11904,
        cache_write: 0,
        reasoning: 64,
      },
    });
    const { thread: _thread, ...shape } = xu;
    expect(keys(cu)).toEqual(keys(shape));

    const r = await get('/usage?by=minute&since=1h');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.series.map((p) => [p.bucket, p.provider, p.model, p.input, p.requests])).toEqual([
      ['2026-11-25T11:30:00.000Z', 'claude', 'claude-haiku-5-5', 4, 2],
      ['2026-11-25T11:30:00.000Z', 'codex', 'gpt-5.5', 2306, 1],
    ]);
    expect(keys(r.body.series[0]!)).toEqual(keys(r.body.series[1]!));
    expect(r.body.totals).toMatchObject({ input: 2310, output: 260, requests: 3, reasoning: 64 });
    // Unknown cost is explicit: the codex row has no priced cost, the totals say how many records are unpriced.
    expect(r.body.series.map((p) => [p.provider, p.unpriced])).toEqual([
      ['claude', 0],
      ['codex', 1],
    ]);
    expect(r.body.totals.unpriced).toBe(1);
    expect(r.body.totals.cost_usd).toBe(0.001696);
  });

  it('aggregates buckets per minute, hour and day; filters by project/provider; estimates missing cost', async () => {
    const { node, project, mk } = setup();
    const run = mk('claude', 'haiku');
    const usage = (n: number, at: string, seq: number) =>
      app.transcripts!.ingest(node.id, run.id, [
        {
          seq,
          at,
          line: '{}',
          events: [
            {
              kind: 'usage',
              model: 'claude-haiku-5-5',
              usage: { input: n, output: n, cache_read: 0, cache_write: 0, requests: 1 },
            },
          ] as never,
        },
      ]);
    usage(1_000_000, '2026-11-25T10:05:01.000Z', 1);
    usage(1_000_000, '2026-11-25T10:05:59.000Z', 2);
    usage(2_000_000, '2026-11-25T10:40:00.000Z', 3);
    usage(4_000_000, '2026-11-25T11:10:00.000Z', 4);
    const minute = await get(`/usage?by=minute&since=2026-11-25T10:00:00Z&project=${project.slug}`);
    expect(minute.body.series.map((p) => [p.bucket.slice(11, 16), p.input])).toEqual([
      ['10:05', 2_000_000],
      ['10:40', 2_000_000],
      ['11:10', 4_000_000],
    ]);
    const hour = await get('/usage?by=hour&since=3h');
    expect(hour.body.series.map((p) => [p.bucket, p.input, p.requests])).toEqual([
      ['2026-11-25T10:00:00.000Z', 4_000_000, 3],
      ['2026-11-25T11:00:00.000Z', 4_000_000, 1],
    ]);
    const day = await get('/usage?by=day&since=1d');
    expect(day.body.series).toHaveLength(1);
    // haiku 5.5: (8M in × 0.1 + 8M out × 0.5) / 1M = $4.80, estimated (the event carried no cost).
    expect(day.body.totals.cost_usd).toBeCloseTo(4.8, 6);
    expect(db.repos.runs.get(run.id)!.usage).toMatchObject({ cost_estimated: true, requests: 4 });
    expect((await get('/usage?provider=codex&since=1d')).body.series).toEqual([]);
    expect((await get('/usage?since=yesterday')).status).toBe(400);
    expect((await get('/usage?project=nope')).status).toBe(404);
    expect((await get('/usage?since=1h&until=2026-11-25T10:00:00Z')).status).toBe(400);
  });

  it('prices runs on Claude Opus 5.6 and Sonnet 5.6, never as unknown or $0 (VM-2217)', async () => {
    const { node, mk } = setup();
    const usage = { input: 12_000, output: 48_000, cache_read: 3_400_000, cache_write: 150_000, requests: 3 };
    const runs = (['claude-opus-5-6', 'claude-sonnet-5-6'] as const).map((model) => {
      const run = mk('claude', model);
      app.transcripts!.ingest(node.id, run.id, [
        { seq: 1, at: '2026-11-25T11:00:00.000Z', line: '{}', events: [{ kind: 'usage', model, usage }] as never },
      ]);
      return db.repos.runs.get(run.id)!.usage;
    });
    // opus 5.6 $4/$20, cache read $0.20, 1-hour write $8; sonnet 5.6 half of it.
    expect(runs[0]).toMatchObject({ cost_usd: 2.888, cost_estimated: true, cost_unknown: false });
    expect(runs[1]).toMatchObject({ cost_usd: 1.444, cost_estimated: true, cost_unknown: false });
    const r = await get('/usage?by=day&since=1d');
    expect(r.body.totals.cost_usd).toBeCloseTo(4.332, 6);
  });

  it('records usage per run and hour too, so the breakdown matches the series (VM-1007)', async () => {
    const { node, mk } = setup();
    const a = mk('claude', 'haiku');
    const b = mk('codex', 'gpt-5.5');
    feed(node.id, a, new ClaudeCodeAdapter(), lines('claude', 'tool-call'), '2026-11-25T10:30:10.000Z');
    feed(node.id, b, new CodexAdapter(), lines('codex', 'tool-call'), '2026-11-25T11:30:40.000Z');
    const series = (await get('/usage?since=1d')).body.totals;
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/usage/breakdown?group_by=run&since=1d',
      headers: { authorization: `Bearer ${owner}` },
    });
    const breakdown = res.json() as { totals: typeof series; groups: { key: string }[] };
    expect(breakdown.totals).toEqual(series);
    expect(breakdown.groups.map((g) => g.key).sort()).toEqual([a.id, b.id].sort());
  });

  it('group=account splits the series per account with account_id; null without one (VM-740)', async () => {
    const { node, project } = setup();
    const a = db.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' });
    const b = db.repos.accounts.create({ provider: 'claude', name: 'claude-b', kind: 'subscription' });
    const mk = (account_id: string | null) =>
      db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        node_id: node.id,
        provider: 'claude',
        model: 'haiku',
        effort: 'low',
        ...(account_id ? { account_id } : {}),
      } as never);
    const use = (run: Run, n: number, seq: number) =>
      app.transcripts!.ingest(node.id, run.id, [
        {
          seq,
          at: '2026-11-25T10:05:00.000Z',
          line: '{}',
          events: [
            { kind: 'usage', model: 'claude-haiku-5-5', usage: { input: n, output: 0, cache_read: 0, cache_write: 0 } },
          ] as never,
        },
      ]);
    use(mk(a.id), 100, 1);
    use(mk(b.id), 200, 1);
    use(mk(b.id), 50, 1);
    use(mk(null), 7, 1);
    // Without group: one point per bucket × provider × model, no account field.
    const plain = await get('/usage?by=day&since=1d');
    expect(plain.body.series).toHaveLength(1);
    expect(plain.body.series[0]).not.toHaveProperty('account_id');
    const split = await get('/usage?by=day&since=1d&group=account');
    expect(split.status).toBe(200);
    expect(split.body.series.map((p) => [p.account_id, p.input]).sort()).toEqual(
      [
        [a.id, 100],
        [b.id, 250],
        [null, 7],
      ].sort(),
    );
    expect(split.body.totals.input).toBe(357);
    expect((await get('/usage?group=model')).status).toBe(400);
  });
});

describe('live usage of a running turn (task VM-938)', () => {
  const at = '2026-11-25T11:30:10.000Z';
  const exact = {
    input: 4,
    output: 73,
    cache_read: 30345,
    cache_write: 6777,
    reasoning: 0,
    requests: 2,
    cost_usd: 0.00169575,
    cost_unknown: false,
  };

  it('grows with every model call and ends at the exact figures of the result', async () => {
    const { node, mk } = setup();
    const run = mk('claude', 'haiku');
    const raw = lines('claude', 'tool-call');
    const adapter = new ClaudeCodeAdapter();
    const seen: { input: number; cache_read: number; cost: number; live: boolean }[] = [];
    raw.forEach((line, i) => {
      feed(node.id, run, adapter, [line], at, i + 1);
      const u = db.repos.runs.get(run.id)!.usage;
      seen.push({ input: u.input, cache_read: u.cache_read, cost: u.cost_usd, live: !!u.live });
    });
    const result = raw.findIndex((l) => l.includes('"type":"result"'));
    const firstCall = raw.findIndex((l) => l.includes('"type":"assistant"'));
    // Nothing before the first call; after it the totals grow (with an estimated cost) while the turn runs.
    expect(seen[firstCall - 1]).toEqual({ input: 0, cache_read: 0, cost: 0, live: false });
    expect(seen[firstCall]).toMatchObject({ input: 2, cache_read: 11839, live: true });
    expect(seen[firstCall]!.cost).toBeGreaterThan(0);
    expect(seen[result - 1]).toMatchObject({ input: 4, cache_read: 30345, live: true });
    for (let i = firstCall + 1; i < result; i++)
      expect(seen[i]!.cache_read).toBeGreaterThanOrEqual(seen[i - 1]!.cache_read);
    // The result replaces the provisional part: the same totals as if only the exact figures had been recorded.
    expect(db.repos.runs.get(run.id)!.usage).toEqual(exact);
    const r = await get('/usage?by=minute&since=1h');
    expect(r.body.series.map((p) => [p.model, p.input, p.output, p.cache_read, p.cache_write, p.requests])).toEqual([
      ['claude-haiku-5-5', 4, 73, 30345, 6777, 2],
    ]);
    expect(r.body.totals.cost_usd).toBe(0.001696);
  });

  it('counts a call reported on several lines once and keeps the account windows in step', () => {
    const { node, mk } = setup();
    const account = db.repos.accounts.create({ provider: 'claude', name: 'claude-a', kind: 'subscription' });
    const run = db.repos.runs.update(mk('claude', 'haiku').id, { account_id: account.id } as never) as Run;
    const call = (id: string, output: number) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          id,
          model: 'claude-haiku-5-5',
          content: [{ type: 'text', text: 'x' }],
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 100,
            output_tokens: output,
          },
        },
      });
    const adapter = new ClaudeCodeAdapter();
    feed(node.id, run, adapter, [call('m1', 5), call('m1', 40), call('m2', 7)], at);
    expect(db.repos.runs.get(run.id)!.usage).toMatchObject({
      input: 20,
      output: 47,
      cache_read: 2000,
      cache_write: 200,
      requests: 2,
      live: { input: 20, output: 47, cache_read: 2000, cache_write: 200, requests: 2 },
    });
    expect(db.repos.accounts.get(account.id)!.usage_windows.five_hour).toMatchObject({ input: 20, output: 47 });
    const result = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 2,
      result: 'ok',
      model_usage_since_last_result: {
        'claude-haiku-5-5': {
          inputTokens: 20,
          outputTokens: 60,
          cacheReadInputTokens: 2000,
          cacheCreationInputTokens: 200,
          costUSD: 0.01,
        },
      },
    });
    feed(node.id, run, adapter, [result], at, 4);
    const u = db.repos.runs.get(run.id)!.usage;
    expect(u).toMatchObject({ input: 20, output: 60, cache_read: 2000, cache_write: 200, requests: 2, cost_usd: 0.01 });
    expect(u.live).toBeUndefined();
    expect(u.cost_estimated).toBeUndefined();
    expect(db.repos.accounts.get(account.id)!.usage_windows.five_hour).toMatchObject({
      input: 20,
      output: 60,
      cost_usd: 0.01,
    });
  });

  it('a new process keeps the usage of a turn that never got its result', () => {
    const { node, mk } = setup();
    const run = mk('claude', 'haiku');
    const raw = lines('claude', 'tool-call');
    const calls = raw.filter((l) => l.includes('"type":"assistant"'));
    const init = raw.find((l) => l.includes('"subtype":"init"'))!;
    const adapter = new ClaudeCodeAdapter();
    // The process dies after the calls; the resumed session starts with init and runs the whole turn again.
    feed(node.id, run, newProcess(adapter), [init, ...calls], at);
    const killed = db.repos.runs.get(run.id)!.usage;
    expect(killed).toMatchObject({ input: 4, cache_read: 30345 });
    feed(node.id, run, newProcess(adapter), raw, at, 2 + calls.length);
    const u = db.repos.runs.get(run.id)!.usage;
    expect(u.live).toBeUndefined();
    expect(u).toMatchObject({ input: 4 + 4, cache_read: 30345 * 2, output: 22 + 73 });
  });
});
