// Environments and deployments end-to-end in real Docker (task 160, testing session 39):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/master/test/deploy-docker.it.test.ts
// A real master with its in-process node (real DockerRuntime + WorkspaceManager) deploys a sample project through the
// API: the deploy action runs as a job container from vibemachine-run:dev in a fresh checkout, the deployment records
// the repo's commit and passes a health check against a local listener; a failing command and a health check that
// never answers end `failed` with an inbox item; an approval environment waits for the owner's answer. Needs
// vibemachine-run:dev. Containers are memory-capped and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerRuntime, NodeDataDir, WorkspaceManager } from '@vibem/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { startLocalNode } from '../src/nodes/local.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';
import { neutralProbe } from './neutral-probe.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const IMAGE = 'vibemachine-run:dev';
let tmp: string;
const cleanups: (() => Promise<void> | void)[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

async function until(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  if (enabled) tmp = await mkdtemp(join(tmpdir(), 'vibem-deploy-it-'));
});
afterAll(async () => {
  if (!enabled) return;
  for (const c of cleanups.splice(0).reverse()) await c();
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('deployments in real Docker (task 160)', () => {
  it('deploys, records the commit, checks health; failures and the approval gate', { timeout: 300_000 }, async () => {
    const bare = join(tmp, 'demo.git');
    git(tmp, 'init', '--quiet', '--bare', '-b', 'main', bare);
    const seed = join(tmp, 'seed');
    git(tmp, 'init', '--quiet', '-b', 'main', seed);
    execFileSync('sh', ['-c', 'echo "# Demo" > "$1/README.md"', 'sh', seed]);
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', bare, 'main');
    const head = git(tmp, '--git-dir', bare, 'rev-parse', 'main');

    // Health endpoint of the "deployed app".
    let healthHits = 0;
    const health: Server = createServer((_req, res) => {
      healthHits += 1;
      res.writeHead(200).end('ok');
    });
    const healthPort = await freeTestPort(3101);
    await new Promise<void>((r) => health.listen(healthPort, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => health.close(() => r())));
    const deadPort = await freeTestPort(3101);

    const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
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
    });
    const url = `http://127.0.0.1:${port}`;
    const local = startLocalNode({
      probe: neutralProbe,
      nodes: app.nodes!,
      url,
      name: 'pi',
      dataDir,
      env: { VIBEM_RUN_IMAGE: IMAGE },
      spoolDir: join(tmp, 'spool'),
      runtime: new DockerRuntime({ defaultLimits: { memoryMb: 512, cpus: 1, pids: 256 } }),
      workspace: new WorkspaceManager(join(tmp, 'workspaces'), undefined, { protocols: ['file'] }),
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
      initialBackoffMs: 50,
    });
    cleanups.push(() => local.stop());
    await until(() => local.agent.state === 'connected', 10_000);
    await until(() => db.repos.nodes.get(local.node.id)?.last_heartbeat !== null, 10_000);

    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    db.repos.repos.create({
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: bare,
      provider_access: true,
    } as never);
    const owner = tokens.create({ scope: 'owner' }).secret;
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${owner}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
    };
    const containersLeft = () =>
      execFileSync(
        'docker',
        ['ps', '-aq', '--filter', 'label=vibem.kind=job', '--filter', `label=vibem.project=${project.id}`],
        { encoding: 'utf8' },
      ).trim();
    const finished = async (id: string) => {
      let d: Record<string, unknown> = {};
      const end = Date.now() + 120_000;
      while (Date.now() < end) {
        d = (await api('GET', `/deployments/${id}`)).body;
        if (['succeeded', 'failed', 'rejected'].includes(d.status as string)) return d;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(`deployment ${id} still ${String(d.status)}`);
    };
    const env = (name: string, extra: Record<string, unknown>) =>
      api('POST', '/projects/demo/environments', {
        name,
        deploy: { kind: 'script', command: 'test -f README.md && echo deployed', timeout_minutes: 2, memory_mb: 256 },
        ...extra,
      });

    // 1. Ungated deploy: action in a fresh checkout, commit per repo, health check passes.
    const dev = await env('dev', { health: { url: `http://127.0.0.1:${healthPort}/health`, timeout_seconds: 20 } });
    expect(dev.status, JSON.stringify(dev.body)).toBe(201);
    const d1 = await api('POST', `/environments/${dev.body.id as string}/deploy`);
    expect(d1.status, JSON.stringify(d1.body)).toBe(202);
    expect(d1.body.status).toBe('queued');
    const r1 = await finished(d1.body.id as string);
    expect(r1.status, JSON.stringify(r1)).toBe('succeeded');
    expect(r1.commits).toEqual({ workspace: head });
    expect(healthHits).toBeGreaterThan(0);

    // 2. A failing deploy command → failed + a non-blocking inbox item.
    const broken = await api('POST', '/projects/demo/environments', {
      name: 'broken',
      deploy: { kind: 'script', command: 'echo boom >&2; exit 3', timeout_minutes: 2, memory_mb: 256 },
    });
    expect(broken.status).toBe(201);
    const d2 = await api('POST', `/environments/${broken.body.id as string}/deploy`);
    const r2 = await finished(d2.body.id as string);
    expect(r2.status).toBe('failed');
    expect(String(r2.error)).toMatch(/3|boom/);

    // 3. Health check that never answers → failed + inbox item.
    const sick = await env('sick', { health: { url: `http://127.0.0.1:${deadPort}/health`, timeout_seconds: 3 } });
    const d3 = await api('POST', `/environments/${sick.body.id as string}/deploy`);
    const r3 = await finished(d3.body.id as string);
    expect(r3.status).toBe('failed');
    expect(r3.commits).toEqual({ workspace: head });
    const items = (await api('GET', '/inbox?project=demo')).body.items as {
      title: string;
      blocking: boolean;
      status: string;
    }[];
    const failItems = items.filter((i) => /broken|sick/.test(i.title));
    expect(failItems.length, JSON.stringify(items.map((i) => i.title))).toBe(2);
    expect(failItems.every((i) => !i.blocking)).toBe(true);

    // 4. Approval gate: pending_approval until the owner approves, then it deploys.
    const prod = await env('prod', { gate: 'approval' });
    const d4 = await api('POST', `/environments/${prod.body.id as string}/deploy`);
    expect(d4.status).toBe(202);
    expect(d4.body.status).toBe('pending_approval');
    const itemId = d4.body.inbox_item_id as string;
    expect(itemId).toBeTruthy();
    expect((await api('POST', `/environments/${prod.body.id as string}/deploy`)).status).toBe(409);
    expect((await api('GET', `/deployments/${d4.body.id as string}`)).body.status).toBe('pending_approval');
    const ans = await api('POST', `/inbox/${itemId}/answer`, { option: 'approve' });
    expect(ans.status, JSON.stringify(ans.body)).toBeLessThan(300);
    const r4 = await finished(d4.body.id as string);
    expect(r4.status, JSON.stringify(r4)).toBe('succeeded');
    expect(r4.commits).toEqual({ workspace: head });

    // 5. A rejected approval never deploys.
    const d5 = await api('POST', `/environments/${prod.body.id as string}/deploy`);
    await api('POST', `/inbox/${d5.body.inbox_item_id as string}/answer`, { option: 'reject' });
    expect((await finished(d5.body.id as string)).status).toBe('rejected');

    const list = (await api('GET', '/projects/demo/deployments')).body.items as { status: string }[];
    expect(list.map((d) => d.status)).toEqual(['rejected', 'succeeded', 'failed', 'failed', 'succeeded']);
    // No job container is left behind.
    await until(() => containersLeft() === '', 30_000);
  });
});
