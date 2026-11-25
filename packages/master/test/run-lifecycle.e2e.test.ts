// Run lifecycle over the node channel (task 268): `POST /projects/:id/runs` on a real master with its in-process
// node; the node's RunExecutor plays a recorded Codex run on a FakeRuntime → running → succeeded, transcript stored,
// usage recorded, run token revoked; `POST /runs/:id/stop` stops a hanging session.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir } from '@vibem/node';
import type { Run } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { startLocalNode } from '../src/nodes/local.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const fixture = (name: string) =>
  readFileSync(
    join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', `${name}.jsonl`),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);

async function setup() {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-run-e2e-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  const port = await freeTestPort(3101);
  await app.listen({ port, host: '127.0.0.1' });
  cleanups.push(async () => {
    await app.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}`;
  const runtime = new FakeRuntime();
  const local = startLocalNode({
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir,
    env: {},
    spoolDir: join(tmp, 'spool'),
    runtime,
    workspace: {
      prepare: (input) =>
        Promise.resolve({
          sessionId: input.sessionId,
          dir: `/work/${input.sessionId}`,
          metaDir: `/meta/${input.sessionId}`,
          mounts: [],
          user: '1000:1000',
          repos: [],
          env: {},
        }),
    },
    diskUsage: () =>
      Promise.resolve({
        measured_at: new Date().toISOString(),
        images_mb: 0,
        caches_mb: 0,
        workspaces_mb: 0,
        total_mb: 0,
        runs: {},
      }),
    inventory: () =>
      Promise.resolve({
        collected_at: new Date().toISOString(),
        containers: [],
        images: [],
        volumes: [],
        networks: [],
        truncated: false,
        error: null,
      }),
    dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }) as never,
    initialBackoffMs: 20,
  });
  cleanups.push(() => local.stop());
  await until(() => local.agent.state === 'connected');
  await until(() => db.repos.nodes.get(local.node.id)?.last_heartbeat !== null);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  db.repos.projects.update(project.id, {
    config_overrides: { modes: { dev: { provider: 'codex', model: 'gpt-6-luna', effort: 'low' } } },
  } as never);
  // A Codex node login on this node (task 41): the heartbeat reports it, the master lists the node.
  const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
  db.repos.accounts.update(acc.id, { nodes: [local.node.id] });
  const call = async <T = Run>(method: 'GET' | 'POST', path: string, body?: object) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${owner}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  return { db, app, call, runtime, node: local.node, account: acc };
}

describe('run lifecycle over the node channel (task 268)', () => {
  it('start → node runs the session → running → succeeded with transcript and usage', async () => {
    const t = await setup();
    t.runtime.script({ output: fixture('recorded-tool-call'), exitCode: 0 });
    const started = await t.call('POST', '/projects/demo/runs', { mode: 'dev' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ node_id: t.node.id, account_id: t.account.id, provider: 'codex' });
    const id = started.body.id;
    await until(() => !['queued', 'starting', 'running'].includes(t.db.repos.runs.get(id)!.status));
    expect(t.db.repos.runs.get(id)?.status).toBe('succeeded');
    const run = t.db.repos.runs.get(id)!;
    expect(run).toMatchObject({ reason: 'agent finished', session_ref: '01a213c3-68c5-7af1-88d5-b9fc019e06c2' });
    expect(run.started_at).not.toBeNull();
    expect(run.usage.output).toBe(41);
    const spec = t.runtime.started[0]!;
    expect(spec.env.VIBEM_RUN_ID).toBe(id);
    expect(spec.env.VIBEM_TOKEN).toMatch(/^vbm_/);
    expect(spec.env.CODEX_HOME).toBe('/vibem/account/codex');
    // The run token died with the run.
    expect(t.db.repos.apiTokens.list({ scope: `run:${id}` })).toHaveLength(0);
    const transcript = await t.call<{ items: { events: { kind: string }[] }[] }>('GET', `/runs/${id}/transcript`);
    expect(transcript.body.items.flatMap((i) => i.events.map((e) => e.kind))).toContain('tool');
    const types = t.db.repos.events.list({ order: 'asc' }).map((e) => e.type);
    expect(types.filter((x) => x.startsWith('run.'))).toEqual(['run.queued', 'run.started', 'run.ended']);
  });

  it('stop: the node interrupts the session and the run ends stopped by the owner', async () => {
    const t = await setup();
    t.runtime.script({ hang: true });
    const started = await t.call('POST', '/projects/demo/runs', {});
    const id = started.body.id;
    await until(() => t.db.repos.runs.get(id)?.status === 'running');
    const stop = await t.call('POST', `/runs/${id}/stop`);
    expect(stop.body.reason).toBe('stopped by owner');
    await until(() => t.db.repos.runs.get(id)?.status === 'stopped');
    expect(t.db.repos.runs.get(id)?.reason).toBe('stopped by owner');
  });
});
