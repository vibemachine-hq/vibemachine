// M2 acceptance core with real Docker and the mock Codex CLI (task 270):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/master/test/run-docker.it.test.ts
// A real master with its in-process node (real DockerRuntime + WorkspaceManager) starts a dev run of a sample project:
// the container from vibemachine-run:dev runs the mock `codex` (tool version `mock` in the node data dir), which edits a
// file and commits; the node pushes `vibem/run-<id>` to the (local bare) remote; transcript and usage are stored.
// Needs vibemachine-run:dev (scripts/run-image-smoke.sh builds it). Containers are memory-capped and removed.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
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
  if (enabled) tmp = await mkdtemp(join(tmpdir(), 'vibem-run-it-'));
});
afterAll(async () => {
  if (!enabled) return;
  for (const c of cleanups.splice(0).reverse()) await c();
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('a dev run in real Docker with the mock Codex CLI (task 270)', () => {
  it('runs, commits, pushes vibem/run-<id>, stores transcript and usage', { timeout: 240_000 }, async () => {
    // Sample project remote: a bare repo with a README.
    const bare = join(tmp, 'demo.git');
    git(tmp, 'init', '--quiet', '--bare', '-b', 'main', bare);
    const seed = join(tmp, 'seed');
    git(tmp, 'init', '--quiet', '-b', 'main', seed);
    execFileSync('sh', ['-c', 'echo "# Demo" > "$1/README.md"', 'sh', seed]);
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', bare, 'main');

    // Node data dir with the mock codex as tool version `mock` (SPEC §17.31).
    const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
    const toolDir = join(dataDir.path('tools'), 'codex', 'mock');
    await mkdir(toolDir, { recursive: true });
    execFileSync('node', [kit, toolDir, 'codex', '--scenario', 'dev-session']);
    await symlink('mock', join(dataDir.path('tools'), 'codex', 'current'));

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
      nodes: app.nodes!,
      url,
      name: 'pi',
      dataDir,
      env: { VIBEM_RUN_IMAGE: IMAGE },
      spoolDir: join(tmp, 'spool'),
      runtime: new DockerRuntime({ defaultLimits: { memoryMb: 1024, cpus: 1, pids: 256 } }),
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
    db.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 5 } },
        resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
      },
    } as never);
    db.repos.repos.create({ project_id: project.id, name: 'workspace', role: 'workspace', remote: bare } as never);
    const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
    db.repos.accounts.update(acc.id, { nodes: [local.node.id] });
    const owner = tokens.create({ scope: 'owner' }).secret;

    const res = await fetch(`${url}/api/v1/projects/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dev' }),
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    cleanups.push(() => {
      const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
    });
    await until(() => !['queued', 'starting', 'running'].includes(db.repos.runs.get(id)!.status), 200_000);

    const run = db.repos.runs.get(id)!;
    expect(run.reason).toBe('agent finished');
    expect(run.status).toBe('succeeded');
    const branch = `vibem/run-${id}`;
    expect(run.branches).toEqual({ workspace: branch });
    expect(run.commits).toEqual([
      { repo: 'workspace', sha: expect.stringMatching(/^[0-9a-f]{40}$/), message: 'feat: add greeting' },
    ]);
    // The branch is on the remote with the agent's file.
    expect(git(tmp, '--git-dir', bare, 'show', `${branch}:src/hello.txt`)).toBe('hello VibeMachine');
    // Transcript and usage stored on the master.
    const kinds = app.transcripts!.read(id).items.flatMap((i) => ('events' in i ? i.events.map((e) => e.kind) : []));
    expect(kinds).toEqual(expect.arrayContaining(['session', 'tool', 'text', 'usage', 'result']));
    expect(run.usage.output).toBe(340);
    // No container is left behind.
    expect(
      execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' }).trim(),
    ).toBe('');
  });
});
