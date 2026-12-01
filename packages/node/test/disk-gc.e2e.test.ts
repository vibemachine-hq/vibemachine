// Disk GC over the node channel (task 132): a real master and a node agent built with `nodeCapabilities` whose disk
// access is faked — `POST /nodes/:id/gc` previews by default, removes with `dry_run: false`, and passes the master's
// project states to the node.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeDiskGcResult } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import {
  NodeAgent,
  NodeDataDir,
  joinMaster,
  nodeCapabilities,
  nodeHello,
  type DiskDocker,
  type DiskFs,
} from '../src/index.js';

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

describe('disk GC over the node channel (task 132)', () => {
  it('previews by default, removes with dry_run false, keeps caches of active projects', async () => {
    // Stored times near the real clock: the master calls a project active by runs of the last 7 days (it read the
    // fixed 2026-11-24 test clock as stale from 2026-12-01 on, VM-253).
    const db = memoryDb(Date.now());
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      git: new FakeGitProvider(),
    });
    let port = await freeTestPort(3108);
    for (;;) {
      try {
        await app.listen({ port, host: '127.0.0.1' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
        port = await freeTestPort(port + 1);
      }
    }
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.runs.create({ project_id: shop.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' });
    const tools = db.repos.projects.create({ slug: 'tools', name: 'Tools' });

    const dir = await mkdtemp(join(tmpdir(), 'vibem-gc-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    const MB = 1024 * 1024;
    const sizes = new Map([
      [dataDir.path('cache'), 300 * MB],
      [join(dataDir.path('cache'), shop.id), 100 * MB],
      [join(dataDir.path('cache'), tools.id), 200 * MB],
    ]);
    const removed: string[] = [];
    const fs: DiskFs = {
      du: (p) => Promise.resolve(removed.some((r) => p.startsWith(r)) ? 0 : (sizes.get(p) ?? 0)),
      list: (p) =>
        Promise.resolve(
          p === dataDir.path('cache') ? [shop.id, tools.id].filter((id) => !removed.includes(join(p, id))) : [],
        ),
      remove: (p) => {
        removed.push(p);
        sizes.set(dataDir.path('cache'), (sizes.get(dataDir.path('cache')) ?? 0) - (sizes.get(p) ?? 0));
        return Promise.resolve();
      },
    };
    const docker: DiskDocker = {
      images: () => Promise.resolve([]),
      containers: () => Promise.resolve([]),
      removeImage: () => Promise.resolve(),
    };

    const jt = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      ...nodeCapabilities({
        dataDir,
        env: {},
        diskFs: fs,
        diskDocker: docker,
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
        dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }),
      }),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');

    const gc = async (body: object) => {
      const res = await fetch(`${url}/api/v1/nodes/pi/gc`, {
        method: 'POST',
        headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as NodeDiskGcResult };
    };
    // No heartbeat yet: no budget, so a target is needed.
    expect((await gc({})).status).toBe(409);

    const plan = await gc({ target_mb: 50 });
    expect(plan.status).toBe(200);
    expect(plan.body).toMatchObject({ node_name: 'pi', dry_run: true, before_mb: 300, after_mb: 100 });
    expect(plan.body.items.map((i) => [i.step, i.label])).toEqual([['inactive_cache', 'tools']]);
    expect(removed).toEqual([]);

    const done = await gc({ target_mb: 50, dry_run: false });
    expect(done.body).toMatchObject({ dry_run: false, after_mb: 100, over_target: true });
    expect(removed).toEqual([join(dataDir.path('cache'), tools.id)]);
  });
});
