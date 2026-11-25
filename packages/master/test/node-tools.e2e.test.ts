// Tool updates over the node channel (task 211): `GET /nodes/:id/tools`, `POST /nodes/:id/tools/:name/update|rollback`
// on a real master with its in-process node; the node's ToolManager uses a fake registry and installer.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir, type ToolInstaller } from '@vibem/node';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { startLocalNode } from '../src/nodes/local.js';
import { ToolUpdateScheduler } from '../src/tools/updates.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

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

async function setup() {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-e2e-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  let latest = '0.172.0';
  const installer: ToolInstaller = {
    async install(_pkg, version, dir) {
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), version === '0.180.0' ? 'segfault' : `codex-cli ${version}`);
    },
    smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
  };
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    // The master's registry (scheduled checks, task 279) and the node's (updates) answer the same.
    toolRegistry: { latest: () => Promise.resolve(latest) },
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  const url = `http://127.0.0.1:${port}`;
  const local = startLocalNode({
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir,
    env: {},
    spoolDir: join(tmp, 'spool'),
    toolRegistry: { latest: () => Promise.resolve(latest) },
    toolInstaller: installer,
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
    initialBackoffMs: 20,
  });
  cleanups.push(async () => {
    local.stop();
    await app.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  await until(() => local.agent.state === 'connected');
  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) => {
    const res = await fetch(`${url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${owner}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  return { call, app, db, dataDir, setLatest: (v: string) => (latest = v) };
}

describe('tool updates over the node channel (task 211)', () => {
  it('lists, updates (install + smoke + switch), refuses a broken version and rolls back; audited', async () => {
    const { call, db, dataDir, setLatest } = await setup();
    const empty = await call('GET', '/nodes/pi/tools');
    expect(empty.status).toBe(200);
    expect(empty.body.tools).toEqual([
      { name: 'claude', package: '@anthropic-ai/claude-code', current: null, versions: [] },
      { name: 'codex', package: '@openai/codex', current: null, versions: [] },
    ]);

    const first = await call('POST', '/nodes/pi/tools/codex/update', {});
    expect(first.body).toMatchObject({
      node_name: 'pi',
      name: 'codex',
      previous: null,
      current: '0.172.0',
      action: 'installed',
      smoke: 'codex-cli 0.172.0',
    });
    setLatest('0.175.0');
    expect((await call('POST', '/nodes/pi/tools/codex/update', {})).body).toMatchObject({ current: '0.175.0' });

    const broken = await call('POST', '/nodes/pi/tools/codex/update', { version: '0.180.0' });
    expect(broken.status).toBe(502);
    expect(JSON.stringify(broken.body)).toContain('smoke_failed');
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');

    expect((await call('POST', '/nodes/pi/tools/codex/rollback', {})).body).toMatchObject({
      previous: '0.175.0',
      current: '0.172.0',
      action: 'switched',
    });
    expect((await call('POST', '/nodes/pi/tools/vim/update', {})).status).toBe(400);
    expect((await call('POST', '/nodes/pi/tools/codex/rollback', { version: '9.9.9' })).status).toBe(400);
    expect((await call('POST', '/nodes/pi/tools/codex/update', { version: 'latest' })).status).toBe(400);

    const listed = await call('GET', '/nodes/pi/tools');
    expect(listed.body.tools).toContainEqual({
      name: 'codex',
      package: '@openai/codex',
      current: '0.172.0',
      versions: ['0.172.0', '0.175.0'],
    });
    const audit = db.repos.events
      .list({ limit: 50 })
      .filter((e) => e.type === 'node.tool_changed')
      .map((e) => e.summary);
    expect(audit).toEqual(
      expect.arrayContaining([
        'codex on pi: none → 0.172.0 (update)',
        'codex on pi: 0.172.0 → 0.175.0 (update)',
        'codex on pi: 0.175.0 → 0.172.0 (rollback)',
      ]),
    );
  });

  it('scheduled tool_update jobs act on tools.policy: auto installs, notify asks once, failures keep the old version', async () => {
    const { call, app, db, dataDir, setLatest } = await setup();
    await call('POST', '/nodes/pi/tools/codex/update', {}); // 0.172.0 installed; claude stays uninstalled
    const check = async () => {
      const res = await call('POST', '/nodes/pi/tools/check');
      expect(res.status).toBe(202);
      const id = res.body.job_id as string;
      await until(() => ['succeeded', 'failed'].includes(db.repos.jobs.get(id)!.status));
      return db.repos.jobs.get(id)!.result as { tools: Record<string, { outcome: string; current: string | null }> };
    };
    const open = () => db.repos.inbox.list({ status: 'open' }).map((i) => i.title);

    // auto (default for codex): the new version is installed; claude is left to its first use.
    setLatest('0.175.0');
    const auto = await check();
    expect(auto.tools.codex).toMatchObject({ outcome: 'updated', current: '0.175.0' });
    expect(auto.tools.claude).toMatchObject({ outcome: 'not_installed' });
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');

    // A broken release: the old version stays, one inbox item per version.
    setLatest('0.180.0');
    expect((await check()).tools.codex?.outcome).toBe('failed');
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');
    await check();
    expect(open().filter((t) => t.startsWith('Tool update failed: codex 0.180.0 on pi'))).toHaveLength(1);

    // notify: one inbox item with the command, nothing installed.
    expect((await call('PATCH', '/config', { tools: { policy: { codex: 'notify' } } })).status).toBe(200);
    setLatest('0.176.0');
    expect((await check()).tools.codex?.outcome).toBe('notified');
    expect((await check()).tools.codex?.outcome).toBe('already_notified');
    expect(open()).toContain('Tool update: codex 0.176.0 is available on pi (running 0.175.0)');
    expect(await dataDir.currentTool('codex')).toBe('0.175.0');

    // manual: only the owner updates.
    await call('PATCH', '/config', { tools: { policy: { codex: 'manual' } } });
    expect((await check()).tools.codex?.outcome).toBe('manual');

    // The scheduler queues a check per node once the interval since the last one has passed. Its clock follows the
    // test database's fake clock (memoryDb starts at 2026-11-24T10:00Z, +1 s per write).
    let clock = Date.parse('2026-11-24T11:00:00.000Z');
    const scheduler = new ToolUpdateScheduler({
      jobs: app.jobs!,
      nodes: app.nodes!,
      repos: db.repos,
      now: () => clock,
    });
    expect(app.toolUpdates).toBeInstanceOf(ToolUpdateScheduler);
    expect(scheduler.tick()).toEqual([]);
    clock += 24 * 3_600_000;
    const queued = scheduler.tick();
    expect(queued.map((j) => [j.kind, j.node_id, j.created_by])).toEqual([
      ['tool_update', expect.any(String), 'system'],
    ]);
    expect(scheduler.tick()).toEqual([]);
  });
});
