// Correlation and metrics (task 153, SPEC §17.9): request/trace ids on every request log line and event, W3C
// traceparent propagation, entity ids in logs, Prometheus `/metrics` without secrets in labels.
import { Writable } from 'node:stream';
import type { ActivityEvent, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { createLogger } from '../src/logger.js';
import { parseTraceparent } from '../src/observability/index.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let lines: Record<string, unknown>[];

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  lines = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      for (const l of chunk.toString().split('\n').filter(Boolean))
        lines.push(JSON.parse(l) as Record<string, unknown>);
      cb();
    },
  });
  const redactor = new Redactor();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'info', redactor, destination }),
    redactor,
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = '00f067aa0ba902b7';

describe('correlation', () => {
  it('request logs and the events it caused share request_id and trace_id; traceparent is continued', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/projects/sync-music/tasks',
      headers: {
        authorization: `Bearer ${owner}`,
        'x-request-id': 'cli-42',
        traceparent: `00-${TRACE}-${PARENT}-01`,
      },
      payload: { title: 'traced' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers['x-request-id']).toBe('cli-42');
    const tp = parseTraceparent(res.headers.traceparent as string);
    expect(tp?.trace_id).toBe(TRACE);
    expect(tp?.parent_span_id).not.toBe(PARENT); // our own span

    const task = res.json() as Task;
    const event = mdb.repos.events.list({ type: 'task.created' })[0] as ActivityEvent;
    expect(event).toMatchObject({ request_id: 'cli-42', trace_id: TRACE, task_id: task.id });

    const requestLines = lines.filter((l) => l.request_id === 'cli-42');
    expect(requestLines.map((l) => l.msg)).toEqual(['incoming request', 'request completed']);
    for (const l of requestLines) expect(l.trace_id).toBe(TRACE);
    // The completion line knows which project the request touched.
    expect(requestLines[1]?.project_id).toBe(task.project_id);
  });

  it('task routes put task_id and run requests put run_id into log lines and events', async () => {
    const t = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/projects/sync-music/tasks',
        headers: { authorization: `Bearer ${owner}` },
        payload: { title: 't' },
      })
    ).json() as Task;
    const run = mdb.repos.runs.create({
      project_id: t.project_id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
    });
    const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.key}/start`,
      headers: { authorization: `Bearer ${runToken}` },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const rid = res.headers['x-request-id'] as string;
    expect(rid).toMatch(/^req-[0-9a-f]{16}$/);
    const done = lines.find((l) => l.request_id === rid && l.msg === 'request completed');
    expect(done).toMatchObject({ task_id: t.id, run_id: run.id, project_id: t.project_id });
    const ev = mdb.repos.events.list({ type: 'task.updated' })[0] as ActivityEvent;
    expect(ev).toMatchObject({ request_id: rid, run_id: run.id, task_id: t.id });
  });

  it('malformed incoming ids are replaced, not echoed', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { 'x-request-id': 'bad id\nwith newline', traceparent: '00-zz-yy-01' },
    });
    expect(res.headers['x-request-id']).toMatch(/^req-/);
    expect(parseTraceparent(res.headers.traceparent as string)).toBeDefined();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${PARENT}-01`)).toBeUndefined();
  });
});

describe('/metrics', () => {
  const scrape = (bearer?: string) =>
    app.inject({
      method: 'GET',
      url: '/api/v1/metrics',
      ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
    });

  it('exposes the listed series in Prometheus text format', async () => {
    const run = mdb.repos.runs.create({
      project_id: mdb.repos.projects.getBySlug('sync-music')!.id,
      mode: 'dev',
      provider: 'claude',
      model: 'opus',
      effort: 'low',
    });
    mdb.repos.runs.update(run.id, {
      status: 'running',
      usage: { input: 100, output: 20, cache_read: 5, cache_write: 1, cost_usd: 0.25 },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/projects/sync-music/tasks',
      headers: { authorization: `Bearer ${owner}` },
      payload: { title: 'q' },
    });
    const res = await scrape(owner);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain; version=0.0.4');
    const text = res.body;
    for (const series of [
      '# TYPE vibem_http_requests_total counter',
      'vibem_http_requests_total{method="POST",route="/api/v1/projects/:id/tasks",status="201"} 1',
      '# TYPE vibem_http_request_duration_seconds histogram',
      'vibem_http_request_duration_seconds_bucket{le="+Inf",method="POST",route="/api/v1/projects/:id/tasks"} 1',
      'vibem_tasks{status="ready"} 1',
      'vibem_runs{status="running"} 1',
      'vibem_usage_tokens{kind="input",model="opus",provider="claude"} 100',
      'vibem_usage_cost_usd{model="opus",provider="claude"} 0.25',
      'vibem_outbox_last_seq 1',
      '# TYPE vibem_outbox_lag_events gauge',
      'vibem_process_uptime_seconds',
      'vibem_process_resident_memory_bytes',
      'vibem_metrics_collect_errors 0',
    ]) {
      expect(text, series).toContain(series);
    }
    // Every sample line is `name{labels} value` or `name value`.
    for (const line of text
      .trim()
      .split('\n')
      .filter((l) => !l.startsWith('#'))) {
      expect(line).toMatch(
        /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?[0-9.e+-]+$|^[a-zA-Z_:][\w:]*(\{[^}]*\})? (\+Inf|NaN)$/,
      );
    }
  });

  it('labels hold route templates only — no ids, keys, tokens or query strings', async () => {
    const secret = tokens.create({ scope: 'owner' }).secret;
    await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/SM-999?token=${secret}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    await app.inject({ method: 'GET', url: `/api/v1/no/such/${secret}` });
    const text = (await scrape(owner)).body;
    expect(text).toContain('route="/api/v1/tasks/:id"');
    expect(text).toContain('route="unmatched"');
    expect(text).not.toContain(secret);
    expect(text).not.toContain('vbm_');
    expect(text).not.toContain('SM-999');
  });

  it('needs the owner or a global controller', async () => {
    expect((await scrape()).statusCode).toBe(401);
    const project = mdb.repos.projects.getBySlug('sync-music')!;
    expect((await scrape(tokens.create({ scope: `controller:${project.id}` }).secret)).statusCode).toBe(403);
    expect((await scrape(tokens.create({ scope: 'controller:global' }).secret)).statusCode).toBe(200);
  });
});
