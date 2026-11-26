// Scenario world (task 218): a real master (HTTP on a test port) with its in-process node, the node running sessions
// as local processes (ProcessRuntime) with the mock `claude`/`codex` CLIs (tool version `mock`) and a freshly bundled
// `vibem` CLI, a sample project whose workspace remote is a bare repo served over HTTP, and a git provider that really
// merges. The test chooses each run's scenario; the scheduler is driven by `tick()` (cluster.scheduler off).
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NodeDataDir, WorkspaceManager } from '@vibem/node';
import type { InboxItem, Project, Run, RuntimeSpec, Task } from '@vibem/shared';
import { buildApp } from '../../src/app.js';
import { TokenService } from '../../src/auth/tokens.js';
import type { MasterDatabase } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { createLogger } from '../../src/logger.js';
import { startLocalNode, type LocalNode } from '../../src/nodes/local.js';
import { Redactor } from '../../src/redact.js';
import type { Scheduler } from '../../src/scheduler/service.js';
import { memoryDb } from '../db.js';
import { freeTestPort } from '../ports.js';
import { BareGitProvider, git, serveGit } from './git-server.js';
import { ProcessRuntime } from './process-runtime.js';

const KIT = join(import.meta.dirname, '..', '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
const CLI_BUILD = join(import.meta.dirname, '..', '..', '..', 'cli', 'build.mjs');
const ACTIVE = new Set(['queued', 'starting', 'running']);

export async function until<T>(probe: () => T | undefined | null | false, ms = 30_000, what = 'condition'): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Bundles the vibem CLI from sources once per test file (esbuild, ~1 s). */
let bundled: Promise<string> | undefined;
export function cliBundle(dir: string): Promise<string> {
  bundled ??= (async () => {
    const { bundleCli } = (await import(pathToFileURL(CLI_BUILD).href)) as {
      bundleCli: (out: string) => Promise<string>;
    };
    return dirname(await bundleCli(dir));
  })();
  return bundled;
}

export interface WorldOptions {
  /** Project config overrides (merged over the scenario defaults). */
  config?: Record<string, unknown>;
  /** Files of the sample repo (default: README + a tiny test script). */
  files?: Record<string, string>;
  /** Accounts to create: claude needs the vault secret, codex is a node login on the local node. */
  providers?: ('claude' | 'codex')[];
}

export interface World {
  url: string;
  db: MasterDatabase;
  project: Project;
  owner: string;
  node: LocalNode;
  runtime: ProcessRuntime;
  provider: BareGitProvider;
  bare: string;
  scheduler: Scheduler;
  /** Scenario (built-in name or inline YAML/JSON) for the next started session; falls back to `byMode`. */
  queue: string[];
  byMode: Record<string, string>;
  /** Called when a session starts (its workspace is prepared), e.g. to push a concurrent commit to the remote. */
  onSessionStart?: (spec: RuntimeSpec) => void;
  /** Commits `files` on `branch` of the remote as a human would (a fresh clone, commit, push). */
  pushRemote(branch: string, files: Record<string, string>, message: string): void;
  /** API call as the owner. */
  api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
  addTask(title: string, extra?: Record<string, unknown>): Promise<Task>;
  task(key: string): Task;
  /** Starts a run like `vibem run start` and waits until it ended (and its after-run work settled). */
  runOnce(body?: Record<string, unknown>): Promise<Run>;
  /** One scheduler pass; returns the runs it started, after they ended. */
  tick(): Promise<Run[]>;
  waitEnded(id: string, ms?: number): Promise<Run>;
  inbox(type?: string): InboxItem[];
  /** Reason, raw transcript tail and the node's log of a run, for assertion messages. */
  diagnose(run: Run | undefined): string;
  /** Files of `ref` in the bare remote (`git ls-tree -r`), [] when the ref does not exist. */
  ls(ref: string): string[];
  /** `git show <ref>:<path>` in the bare remote, or null. */
  show(ref: string, path: string): string | null;
  close(): Promise<void>;
}

export async function createWorld(opts: WorldOptions = {}): Promise<World> {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-scn-'));
  const cleanups: (() => Promise<void> | void)[] = [() => rm(tmp, { recursive: true, force: true })];
  const close = async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  };
  try {
    // Remote: bare repo with a README and a tiny test script, served over HTTP.
    const remotes = join(tmp, 'remotes');
    await mkdir(remotes);
    const bare = join(remotes, 'demo.git');
    git(remotes, 'init', '--quiet', '--bare', '-b', 'main', bare);
    const seed = join(tmp, 'seed');
    git(tmp, 'init', '--quiet', '-b', 'main', seed);
    const files = opts.files ?? {
      'README.md': '# Demo\n',
      'test.sh':
        '#!/bin/sh\n# The project test suite: every src/*.txt must be non-empty.\nfor f in src/*.txt; do [ -s "$f" ] || exit 1; done\n',
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(seed, path)), { recursive: true });
      await writeFile(join(seed, path), content);
    }
    git(seed, 'add', '-A');
    git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', bare, 'main');
    const gitPort = await freeTestPort(3101);
    const gitServer = await serveGit(remotes, gitPort);
    cleanups.push(() => gitServer.close());
    const provider = new BareGitProvider(remotes);

    // Node data dir: mock claude + codex as tool version `mock`, the vibem CLI bundle.
    const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    for (const tool of ['claude', 'codex']) {
      const dir = join(dataDir.path('tools'), tool, 'mock');
      await mkdir(dir, { recursive: true });
      execFileSync('node', [KIT, dir, tool]);
      await symlink('mock', join(dataDir.path('tools'), tool, 'current'));
    }
    await dataDir.installCli(await cliBundle(join(tmpdir(), `vibem-scn-cli-${process.pid}`)));

    const world = {} as World;
    world.queue = [];
    world.byMode = { dev: 'happy', test: 'happy', merge: 'happy' };
    const runtime = new ProcessRuntime({
      root: join(tmp, 'proc'),
      envFor: (spec: RuntimeSpec) => {
        world.onSessionStart?.(spec);
        return {
          VIBEM_MOCK_SCENARIO: world.queue.shift() ?? world.byMode[spec.labels?.['vibem.mode'] ?? 'dev'] ?? 'happy',
          VIBEM_MOCK_STATE_DIR: join(tmp, 'mock-state'),
        };
      },
    });
    cleanups.push(() => runtime.killAll());

    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      git: provider,
      scheduler: true,
    });
    // The test drives the scheduler; the global switch keeps its own ticks idle.
    const schedulerSwitch = (on: boolean) => {
      const data = (db.repos.config.get()?.data ?? {}) as Record<string, Record<string, unknown>>;
      db.repos.config.put({ ...data, cluster: { ...data.cluster, scheduler: on ? 'on' : 'off' } } as never);
    };
    schedulerSwitch(false);
    const port = await freeTestPort(gitPort + 1);
    await app.listen({ port, host: '127.0.0.1' });
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;
    const nodeLog: string[] = [];
    const node = startLocalNode({
      log: (msg: string) => nodeLog.push(msg),
      nodes: app.nodes!,
      url,
      name: 'local',
      dataDir,
      env: { VIBEM_RUN_IMAGE: 'process' },
      spoolDir: join(tmp, 'spool'),
      runtime,
      workspace: new WorkspaceManager(join(tmp, 'workspaces'), undefined, { protocols: ['http', 'file'] }),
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
    cleanups.push(() => node.stop());
    await until(() => node.agent.state === 'connected', 10_000, 'node connected');
    await until(() => db.repos.nodes.get(node.node.id)?.last_heartbeat !== null, 10_000, 'heartbeat');

    // Sample project: codex dev/test/merge on the mock, small resources, no network restrictions to enforce.
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const profile = { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 2 };
    db.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: profile, test: profile, merge: profile },
        resources: { mem_limit_mb: 512, cpus: 1, pids: 128 },
        // No MCP servers: their node installs need Docker.
        mcp: { dev: [], test: [], merge: [] },
        ...opts.config,
      },
    } as never);
    db.repos.repos.create({
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: `${gitServer.url}/demo.git`,
    } as never);
    for (const p of opts.providers ?? ['codex']) {
      const acc = db.repos.accounts.create({ provider: p, name: `${p}-mock`, kind: 'subscription' });
      db.repos.accounts.update(acc.id, { nodes: [node.node.id] });
    }
    const owner = tokens.create({ scope: 'owner' }).secret;

    const api = async <T>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${owner}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
    };
    const waitEnded = async (id: string, ms = 60_000) => {
      await until(
        () => {
          const r = db.repos.runs.get(id) as Run | undefined;
          return r && !ACTIVE.has(r.status) ? r : null;
        },
        ms,
        `run ${id} to end`,
      );
      // After-run work (summaries, stall check, merge) runs right after the end; give the merge queue a moment.
      await new Promise((r) => setTimeout(r, 300));
      return db.repos.runs.get(id) as Run;
    };

    Object.assign(world, {
      url,
      db,
      project,
      owner,
      node,
      runtime,
      provider,
      bare,
      scheduler: app.scheduler as Scheduler,
      api,
      async addTask(title: string, extra: Record<string, unknown> = {}) {
        const res = await api<Task>('POST', '/projects/demo/tasks', { title, ...extra });
        if (res.status !== 201) throw new Error(`task create: ${res.status} ${JSON.stringify(res.body)}`);
        return res.body;
      },
      task: (key: string) => db.repos.tasks.resolve(key) as Task,
      async runOnce(body: Record<string, unknown> = {}) {
        const res = await api<Run>('POST', '/projects/demo/runs', body);
        if (res.status !== 201) throw new Error(`run start: ${res.status} ${JSON.stringify(res.body)}`);
        return waitEnded(res.body.id);
      },
      async tick() {
        // The scheduler is off globally for its own ticks; a pass with it on starts what is due.
        schedulerSwitch(true);
        let ids: string[];
        try {
          ids = (await world.scheduler.tick()).started.map((s) => s.run);
        } finally {
          schedulerSwitch(false);
        }
        return Promise.all(ids.map((id) => waitEnded(id)));
      },
      waitEnded,
      diagnose(run: Run | undefined) {
        if (!run) return 'no run';
        const tail = app
          .transcripts!.tail(run.id, 40)
          .map((e) => JSON.stringify(e).slice(0, 600))
          .join('\n');
        return `run ${run.id} ${run.mode} ${run.status}: ${run.reason}\n${tail}\nnode log:\n${nodeLog.slice(-30).join('\n')}`;
      },
      inbox: (type?: string) => db.repos.inbox.list({ project_id: project.id }).filter((i) => !type || i.type === type),
      pushRemote(branch: string, files: Record<string, string>, message: string) {
        const clone = join(tmp, `human-${Date.now()}`);
        git(tmp, 'clone', '--quiet', '-b', branch, bare, clone);
        for (const [path, content] of Object.entries(files)) {
          mkdirSync(dirname(join(clone, path)), { recursive: true });
          writeFileSync(join(clone, path), content);
        }
        git(clone, 'add', '-A');
        git(clone, '-c', 'user.name=Owner', '-c', 'user.email=o@o', 'commit', '--quiet', '-m', message);
        git(clone, 'push', '--quiet', 'origin', branch);
        rmSync(clone, { recursive: true, force: true });
      },
      ls(ref: string) {
        try {
          return git(remotes, '--git-dir', bare, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
        } catch {
          return [];
        }
      },
      show(ref: string, path: string) {
        try {
          return git(remotes, '--git-dir', bare, 'show', `${ref}:${path}`);
        } catch {
          return null;
        }
      },
      close,
    } satisfies Partial<World>);
    return world;
  } catch (err) {
    await close();
    throw err;
  }
}
