// Tables and charts in chats (task VM-1003): a controller or chat session shows rows or a known dataset inline. The
// service with fakes of the data sources here (answered at once, nothing delivered, project scoping, each dataset);
// the routes through the app (create, `GET /chat-requests/:id/data`, the owner-only datasets of a project session).
import type { ChatData as ChatDataView, ChatRequest, NodeHistorySample, Project, Run, RunGroup } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { ChatData } from '../src/runs/chat-data.js';
import { ChatRequests } from '../src/runs/chat-requests.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let project: Project;
let other: Project;
let internal: Project;

const NOW = Date.parse('2026-12-07T10:30:00.000Z');

beforeEach(() => {
  // Stored times near the real clock: the routes read run stats of the last 7 days.
  mdb = memoryDb(Date.now());
  project = mdb.repos.projects.create({ name: 'Data', slug: 'data' } as never) as Project;
  other = mdb.repos.projects.create({ name: 'Other', slug: 'other' } as never) as Project;
  internal = mdb.repos.projects.create({ name: 'Global', slug: 'vibem-global', internal: true } as never) as Project;
});
afterEach(() => mdb.close());

function session(mode: string, projectId = project.id, status = 'running'): Run {
  return mdb.repos.runs.create({
    project_id: projectId,
    mode,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status,
  } as never) as Run;
}

function group(key: Record<string, string | null>, over: Partial<RunGroup> = {}): RunGroup {
  return {
    key,
    runs: 4,
    succeeded: 3,
    failed: 1,
    other: 0,
    active: 0,
    sessions: 0,
    input: 100,
    output: 50,
    cache_read: 0,
    cache_write: 0,
    cost_usd: 1.23456,
    duration_ms: 120_000,
    timed: 4,
    ...over,
  } as RunGroup;
}

function sample(at: string, over: Partial<NodeHistorySample> = {}): NodeHistorySample {
  return {
    at,
    heartbeats: 1,
    cpu_pct: 12.34,
    cpu_max_pct: 20,
    load1: 0.5,
    memory_used_mb: 2048,
    memory_max_mb: 2100,
    memory_total_mb: 8192,
    disk_used_mb: 50_000,
    disk_total_mb: 100_000,
    temperature_max: 55,
    ...over,
  } as NodeHistorySample;
}

describe('tables and charts: the service (VM-1003)', () => {
  let delivered: string[];
  let usageQueries: unknown[];
  let statsQueries: unknown[];
  let svc: ChatRequests;
  let nodeId: string;
  beforeEach(() => {
    delivered = [];
    usageQueries = [];
    statsQueries = [];
    nodeId = (mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never) as { id: string }).id;
    const main = mdb.repos.accounts.create({ provider: 'claude', name: 'main', kind: 'subscription' });
    mdb.repos.accounts.update(main.id, {
      color: 3,
      provider_limits: {
        updated_at: '2026-12-07T10:00:00.000Z',
        windows: [
          {
            name: 'five_hour',
            utilization: 0.4213,
            resets_at: '2026-12-07T12:00:00.000Z',
            status: 'allowed',
            window_minutes: null,
          },
          { name: 'seven_day', utilization: 0.9, resets_at: null, status: 'allowed_warning', window_minutes: null },
        ],
      },
    });
    const data = new ChatData({
      accounts: mdb.repos.accounts,
      projects: mdb.repos.projects,
      now: () => NOW,
      usage: {
        report: (q) => {
          usageQueries.push(q);
          const counters = {
            input: 10,
            output: 5,
            cache_read: 0,
            cache_write: 0,
            reasoning: 0,
            requests: 1,
            unpriced: 0,
          };
          return {
            since: q.since!,
            until: new Date(NOW).toISOString(),
            by: q.by!,
            series: [
              {
                ...counters,
                bucket: '2026-12-07T00:00:00.000Z',
                provider: 'claude',
                model: 'm',
                cost_usd: 2,
                account_id: main.id,
              },
              {
                ...counters,
                bucket: '2026-12-07T00:00:00.000Z',
                provider: 'claude',
                model: 'x',
                cost_usd: 1,
                account_id: main.id,
              },
              {
                ...counters,
                bucket: '2026-12-05T00:00:00.000Z',
                provider: 'codex',
                model: 'm',
                cost_usd: 0.5,
                account_id: null,
              },
            ],
            totals: {},
          } as never;
        },
      },
      runStats: (q) => {
        statsQueries.push(q);
        return {
          group_by: [q.group_by],
          total: 5,
          groups: [
            group({ account_id: main.id }),
            group({ account_id: null }, { succeeded: 0, failed: 0, other: 0, active: 1, timed: 0 }),
          ],
        };
      },
      nodeHistory: {
        list: (id, q) =>
          ({
            node_id: id,
            by: q.by!,
            since: q.since!,
            step_s: 60,
            samples: [
              sample('2026-12-07T10:00:00.000Z'),
              sample('2026-12-07T10:01:00.000Z', { memory_total_mb: null }),
            ],
          }) as never,
      },
      loadNode: (ref) => {
        const n = mdb.repos.nodes.get(ref) ?? mdb.repos.nodes.getByName(ref);
        if (!n) throw Object.assign(new Error('node not found'), { statusCode: 404 });
        return n;
      },
    });
    svc = new ChatRequests({
      repos: mdb.repos,
      data,
      now: () => NOW,
      deliver: async (run, _p, text) => {
        delivered.push(text);
        return run;
      },
    });
  });

  it('inline rows: answered at once, nothing delivered, columns guessed, a chart picks x and number series', async () => {
    const chat = session('chat');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const rows = [
      { run: 'a', cost: 1.5, tokens: 1200, status: 'ok' },
      { run: 'b', cost: 0.25, tokens: 300, status: 'failed' },
    ];
    const table = svc.create(
      chat.id,
      { kind: 'table', spec: { title: 'Run costs', rows, sort: { key: 'cost' } } },
      grant,
      'x',
    );
    expect(table).toMatchObject({
      state: 'answered',
      answer: { shown: true },
      summary: 'shown: 2 rows',
      resolved_by: 'system',
    });
    expect(svc.tableData(table.id, grant)).toMatchObject({
      columns: [
        { key: 'run', label: 'run', format: 'text' },
        { key: 'cost', format: 'number' },
        { key: 'tokens', format: 'number' },
        { key: 'status', format: 'text' },
      ],
      rows,
      generated_at: null,
    });
    const chart = svc.create(
      chat.id,
      {
        kind: 'chart',
        spec: { title: 'Costs', rows, columns: [{ key: 'run' }, { key: 'cost', label: 'Cost', format: 'usd' }] },
      },
      grant,
      'x',
    );
    expect(svc.tableData(chart.id, grant)).toMatchObject({
      columns: [{ key: 'run' }, { key: 'cost', label: 'Cost', format: 'usd' }],
      x: 'run',
      series: ['cost'],
      type: 'bar',
    });
    // Nobody answers or dismisses it; no pending request is left behind.
    await expect(svc.answer(table.id, { shown: true }, 'owner')).rejects.toThrow(/answered/);
    await expect(svc.cancel(table.id, undefined, undefined, 'owner')).rejects.toThrow(/answered/);
    expect(svc.list(chat.id, grant, 'pending').items).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('refuses a spec with both or neither rows and dataset, and series that are not number columns', () => {
    const chat = session('chat');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    expect(() => svc.create(chat.id, { kind: 'table', spec: { title: 'x' } }, grant, 'x')).toThrow(/rows or dataset/);
    expect(() =>
      svc.create(
        chat.id,
        { kind: 'chart', spec: { title: 'x', rows: [{ a: 1 }], dataset: { name: 'account_limits' } } },
        grant,
        'x',
      ),
    ).toThrow(/rows or dataset/);
    const chart = svc.create(
      chat.id,
      { kind: 'chart', spec: { title: 'x', type: 'line', rows: [{ a: 'x', b: 2, c: 'y' }], series: ['c'] } },
      grant,
      'x',
    );
    expect(svc.tableData(chart.id, grant)).toMatchObject({ x: 'a', series: ['b'], type: 'line' });
  });

  it('account usage: a project session sees its own project, per account stacked, whole days', () => {
    const chat = session('controller');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const req = svc.create(
      chat.id,
      { kind: 'chart', spec: { title: 'Usage', dataset: { name: 'account_usage' } } },
      grant,
      'x',
    );
    expect(req.spec).toMatchObject({
      dataset: { name: 'account_usage', range: '7d', metric: 'cost', project: 'data' },
    });
    expect(req.summary).toBe('shown: Account usage');
    const data = svc.tableData(req.id, grant);
    expect(usageQueries[0]).toMatchObject({
      since: '2026-12-01T00:00:00.000Z',
      by: 'day',
      group: 'account',
      project: 'data',
    });
    expect(data.type).toBe('stacked');
    expect(data.x).toBe('at');
    expect(data.rows).toHaveLength(7);
    const main = mdb.repos.accounts.getByName('main')!;
    expect(data.series).toEqual([`acc_${main.id}`, 'acc_none']);
    expect(data.columns.slice(1)).toEqual([
      { key: `acc_${main.id}`, label: 'main', format: 'usd', account_color: 3 },
      { key: 'acc_none', label: 'no account', format: 'usd' },
    ]);
    expect(data.rows.at(-1)).toMatchObject({ at: '2026-12-07T00:00:00.000Z', [`acc_${main.id}`]: 3, acc_none: 0 });
    expect(data.rows[4]).toMatchObject({ at: '2026-12-05T00:00:00.000Z', acc_none: 0.5 });
    expect(data.generated_at).toBe(new Date(NOW).toISOString());

    // Another project's data is refused; the global controller names any.
    expect(() =>
      svc.create(
        chat.id,
        { kind: 'chart', spec: { title: 'U', dataset: { name: 'account_usage', project: 'other' } } },
        grant,
        'x',
      ),
    ).toThrow(/own project/);
    const global = session('controller', internal.id);
    const g = svc.create(
      global.id,
      {
        kind: 'table',
        spec: { title: 'U', dataset: { name: 'run_stats', project: other.slug, group_by: 'account_id', range: '24h' } },
      },
      undefined,
      'x',
    );
    expect(g.spec).toMatchObject({ dataset: { project: 'other' } });
  });

  it('run stats: groups with names, success share, tokens, cost and average duration', () => {
    const chat = session('chat');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const req = svc.create(
      chat.id,
      { kind: 'table', spec: { title: 'Runs', dataset: { name: 'run_stats', group_by: 'account_id' } } },
      grant,
      'x',
    );
    const data = svc.tableData(req.id, grant);
    expect(statsQueries[0]).toMatchObject({
      group_by: 'account_id',
      project: 'data',
      since: '2026-11-30T10:30:00.000Z',
    });
    expect(data.rows).toEqual([
      {
        group: 'main',
        runs: 4,
        succeeded: 3,
        failed: 1,
        success_pct: 75,
        tokens: 150,
        cost_usd: 1.2346,
        avg_duration_ms: 30_000,
      },
      {
        group: '(none)',
        runs: 4,
        succeeded: 0,
        failed: 0,
        success_pct: null,
        tokens: 150,
        cost_usd: 1.2346,
        avg_duration_ms: null,
      },
    ]);
    expect(data.columns[0]).toEqual({ key: 'group', label: 'Account', format: 'text' });
    expect(data).toMatchObject({ x: 'group', series: ['cost_usd'], type: 'bar' });
  });

  it('node history: a node by name, percentages per minute, a line chart; an unknown node is refused', () => {
    const chat = session('controller');
    const grant = { kind: 'run' as const, run: chat.id, project: project.id };
    const req = svc.create(
      chat.id,
      {
        kind: 'chart',
        spec: { title: 'Memory', dataset: { name: 'node_history', node: 'pi', metrics: ['memory', 'memory_mb'] } },
      },
      grant,
      'x',
    );
    expect(req.spec).toMatchObject({ dataset: { node: nodeId, range: '24h' } });
    const data = svc.tableData(req.id, undefined);
    expect(data).toMatchObject({ x: 'at', series: ['memory', 'memory_mb'], type: 'line' });
    expect(data.rows).toEqual([
      { at: '2026-12-07T10:00:00.000Z', memory: 25, memory_mb: 2048 },
      { at: '2026-12-07T10:01:00.000Z', memory: null, memory_mb: 2048 },
    ]);
    expect(data.note).toMatch(/^Node pi, last 24h, averages per minute/);
    // A project session reads node history back with nodes.read (VM-1942); a denied nodes.read refuses it.
    expect(svc.tableData(req.id, grant).rows).toHaveLength(2);
    expect(() =>
      svc.tableData(req.id, grant, () => {
        throw new Error('permission_denied nodes.read');
      }),
    ).toThrow(/permission_denied nodes.read/);
    expect(() =>
      svc.create(
        chat.id,
        { kind: 'chart', spec: { title: 'M', dataset: { name: 'node_history', node: 'nope' } } },
        grant,
        'x',
      ),
    ).toThrow(/node not found/);
  });

  it('account limits: every window of the enabled accounts as used %', () => {
    const global = session('controller', internal.id);
    const req = svc.create(
      global.id,
      { kind: 'chart', spec: { title: 'Limits', dataset: { name: 'account_limits' } } },
      undefined,
      'x',
    );
    const data = svc.tableData(req.id, { kind: 'run', run: global.id, project: internal.id });
    expect(data.rows).toEqual([
      {
        account: 'main',
        provider: 'claude',
        window: 'five_hour',
        used_pct: 42.1,
        resets_at: '2026-12-07T12:00:00.000Z',
        status: 'allowed',
      },
      {
        account: 'main',
        provider: 'claude',
        window: 'seven_day',
        used_pct: 90,
        resets_at: null,
        status: 'allowed_warning',
      },
    ]);
    expect(data).toMatchObject({ x: 'window', series: ['used_pct'], type: 'bar' });
  });

  it('account limits: a window past its reported reset is unknown, not its old share (VM-1984)', () => {
    const codex = mdb.repos.accounts.create({ provider: 'codex', name: 'codex-a', kind: 'subscription' });
    mdb.repos.accounts.update(codex.id, {
      provider_limits: {
        updated_at: new Date(NOW - 20 * 3_600_000).toISOString(),
        windows: [
          {
            name: 'primary',
            utilization: 0.2,
            resets_at: new Date(NOW - 60_000).toISOString(),
            status: null,
            window_minutes: 300,
          },
        ],
      },
    });
    const global = session('controller', internal.id);
    const req = svc.create(
      global.id,
      { kind: 'table', spec: { title: 'Limits', dataset: { name: 'account_limits' } } },
      undefined,
      'x',
    );
    const rows = svc.tableData(req.id, { kind: 'run', run: global.id, project: internal.id }).rows;
    expect(rows.find((r) => r.account === 'codex-a')).toEqual({
      account: 'codex-a',
      provider: 'codex',
      window: 'primary',
      used_pct: null,
      resets_at: null,
      status: 'reset since report',
    });
  });
});

describe('tables and charts: routes (VM-1003)', () => {
  let app: FastifyInstance;
  let tokens: TokenService;
  let owner: string;
  beforeEach(async () => {
    tokens = new TokenService(mdb);
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git: new FakeGitProvider(),
    });
  });
  afterEach(async () => {
    await app.close();
  });

  async function call<T>(method: 'GET' | 'POST', url: string, payload: object | undefined, bearer: string) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() as T };
  }

  it('a session sends a table and a run stats chart; the owner and the session read what they show', async () => {
    const chat = session('chat');
    const token = tokens.create({ scope: `run:${chat.id}` }).secret;
    const table = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'table', spec: { title: 'Costs', rows: [{ name: 'a', cost: 1 }] } },
      token,
    );
    expect(table.status, JSON.stringify(table.body)).toBe(201);
    expect(table.body.state).toBe('answered');
    const rows = await call<ChatDataView>('GET', `/chat-requests/${table.body.id}/data`, undefined, owner);
    expect(rows.status).toBe(200);
    expect(rows.body.rows).toEqual([{ name: 'a', cost: 1 }]);

    const chart = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'chart', spec: { title: 'Runs', dataset: { name: 'run_stats' } } },
      token,
    );
    expect(chart.status, JSON.stringify(chart.body)).toBe(201);
    const stats = await call<ChatDataView>('GET', `/chat-requests/${chart.body.id}/data`, undefined, token);
    expect(stats.status, JSON.stringify(stats.body)).toBe(200);
    // The chat itself is a running chat run of the project, grouped by mode.
    expect(stats.body.rows).toEqual([expect.objectContaining({ group: 'chat', runs: 1 })]);

    // Another session cannot read it; a non-table request has no data.
    const stranger = session('chat');
    const strangerToken = tokens.create({ scope: `run:${stranger.id}` }).secret;
    expect((await call('GET', `/chat-requests/${chart.body.id}/data`, undefined, strangerToken)).status).toBe(403);
    const text = await call<ChatRequest>(
      'POST',
      `/runs/${chat.id}/chat-requests`,
      { kind: 'text', spec: { title: 'Q?' } },
      token,
    );
    const notData = await call<{ error: { details: { reason: string } } }>(
      'GET',
      `/chat-requests/${text.body.id}/data`,
      undefined,
      owner,
    );
    expect(notData.body.error.details.reason).toBe('not_data');
  });
});
