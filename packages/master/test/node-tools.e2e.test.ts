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

describe('tool updates over the node channel (task 211)', () => {
  it('lists, updates (install + smoke + switch), refuses a broken version and rolls back; audited', async () => {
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
    });
    const port = await freeTestPort(3101);
    await app.listen({ port, host: '127.0.0.1' });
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
    const call = async (method: 'GET' | 'POST', path: string, body?: object) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${owner}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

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
    latest = '0.175.0';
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
});
