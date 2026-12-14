// Scenario world (task 218): a real master (HTTP on a test port) with its in-process node, the node running sessions
// as local processes (ProcessRuntime) with the mock `claude`/`codex` CLIs (tool version `mock`) and a freshly bundled
// `vibem` CLI, a sample project whose workspace remote is a bare repo served over HTTP, and a git provider that really
// merges. The test chooses each run's scenario; the scheduler is driven by `tick()` (cluster.scheduler off).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DockerRuntime, NodeDataDir, WorkspaceManager, type RunControl } from '@vibem/node';
import type { InboxItem, Project, Run, Runtime, RuntimeSpec, Task } from '@vibem/shared';
import { buildApp } from '../../src/app.js';
import type { PipelineTargets } from '../../src/pipelines/targets.js';
import { TokenService } from '../../src/auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from '../../src/db/index.js';
import { loadEnv } from '../../src/env.js';
import { createLogger } from '../../src/logger.js';
import { startLocalNode, type LocalNode } from '../../src/nodes/local.js';
import { Redactor } from '../../src/redact.js';
import { FileTranscriptStore } from '../../src/transcripts/index.js';
import type { Scheduler, SchedulerPass } from '../../src/scheduler/service.js';
import { EventBus } from '../../src/events/bus.js';
import { listenOnTestPort } from '../ports.js';
import { BareGitProvider, git, serveGit } from './git-server.js';
import { ProcessRuntime } from './process-runtime.js';
import { neutralProbe } from '../neutral-probe.js';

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
    sweepStaleBundles(dirname(dir));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    const { bundleCli } = (await import(pathToFileURL(CLI_BUILD).href)) as {
      bundleCli: (out: string) => Promise<string>;
    };
    return dirname(await bundleCli(dir));
  })();
  return bundled;
}

/**
 * Removes CLI bundles of test processes that are gone: vitest stops its workers without an 'exit' event, so the
 * handler above often never runs and the bundles piled up in /tmp (a tmpfs on the Pi: 345 dirs, 364 MB of RAM found in
 * testing session 49).
 */
function sweepStaleBundles(parent: string): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(/^vibem-scn-cli-(\d+)$/.exec(name)?.[1]);
    if (!pid || pid === process.pid || alive(pid)) continue;
    rmSync(join(parent, name), { recursive: true, force: true });
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface WorldOptions {
  /** Project config overrides (merged over the scenario defaults). */
  config?: Record<string, unknown>;
  /** Files of the sample repo (default: README + a tiny test script). */
  files?: Record<string, string>;
  /** Accounts to create: claude needs the vault secret, codex is a node login on the local node. */
  providers?: ('claude' | 'codex')[];
  /**
   * Real provider in real Docker (opt-in e2e, task 56): sessions run in `image` with the provider's real CLI and the
   * owner's node login, both taken from the host node data dir `hostData` (the tool hard-linked, the login dir
   * symlinked — never copied: a second copy of a refresh token burns it). Master and git server listen on `host`
   * (the docker0 gateway, reachable from run containers, not from the LAN).
   */
  real?: { provider: 'codex'; model: string; image: string; host: string; hostData: string; account: string };
  /**
   * Repos the git provider creates (projects made through the API, e.g. by a controller) become real bare repos served
   * by the world's git server, so their sessions can clone them (task 450). Default: fake remotes.
   */
  hostRepos?: boolean;
  /** Manual run control of the node (task 184; default: none for local processes, Docker's in real mode). */
  runControl?: RunControl;
  /**
   * The node also offers the host runtime — played by the same local processes — and allows full machine access, so
   * a danger mode session can start (task VM-460). Default: Docker-style sessions only.
   */
  hostRuntime?: boolean;
  /** Transcripts on disk like a real master (`FileTranscriptStore` in the world's temp dir; default: in memory). */
  fileTranscripts?: boolean;
  /** Collects the master's log lines (level debug, no redaction) here, e.g. to prove a value is never logged (VM-995). */
  logLines?: string[];
  /** Pipeline step targets (fakes) instead of the real ones (task VM-997). */
  pipelineTargets?: PipelineTargets;
}

export interface World {
  url: string;
  db: MasterDatabase;
  project: Project;
  owner: string;
  node: LocalNode;
  runtime: Runtime;
  provider: BareGitProvider;
  bare: string;
  scheduler: Scheduler;
  /** The master app (soak tests drop ended runs' transcripts from its in-memory store, VM-592). */
  app: Awaited<ReturnType<typeof buildApp>>;
  /** The world's temp dir: remotes, node data dir, workspaces, file transcripts, mock state. */
  dir: string;
  /** The node's log lines. */
  nodeLog: string[];
  /** Scenario (built-in name or inline YAML/JSON) for the next started session; falls back to `byMode`. */
  queue: string[];
  byMode: Record<string, string>;
  /** Picks the scenario of a starting session (wins over `queue`/`byMode` unless it returns undefined). */
  director?: (spec: RuntimeSpec, mode: string) => Promise<string | undefined> | string | undefined;
  /** Called when a session starts (its workspace is prepared), e.g. to push a concurrent commit to the remote. */
  onSessionStart?: (spec: RuntimeSpec) => void;
  /** Commits `files` on `branch` of the remote as a human would (a fresh clone, commit, push). */
  pushRemote(branch: string, files: Record<string, string>, message: string): void;
  /** API call as the owner, or with `token` (e.g. a session's run token from its env). */
  api<T = unknown>(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: T }>;
  /** The run token a session got (its `VIBEM_TOKEN`). */
  runToken(spec: RuntimeSpec): string;
  addTask(title: string, extra?: Record<string, unknown>): Promise<Task>;
  task(key: string): Task;
  /** Starts a run like `vibem run start` and waits until it ended (and its after-run work settled). */
  runOnce(body?: Record<string, unknown>): Promise<Run>;
  /** The last scheduler pass of `tick()` (refusals explain why nothing started). */
  lastPass?: SchedulerPass;
  /** One scheduler pass; returns the runs it started, after they ended. */
  tick(): Promise<Run[]>;
  waitEnded(id: string, ms?: number): Promise<Run>;
  /** Waits for the next state transition after status, using the run event stream rather than polling. */
  waitForRunStateChange(runId: string, fromStatus: Run['status'], ms?: number): Promise<Run>;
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
  // Real mode hard-links the host's tool into the data dir: same filesystem (the NVMe), not the /tmp tmpfs.
  const tmp = await mkdtemp(join(opts.real ? '/var/tmp' : tmpdir(), 'vibem-scn-'));
  const cleanups: (() => Promise<void> | void)[] = [
    () => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
  ];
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
    const host = opts.real?.host ?? '127.0.0.1';
    const gitServer = await serveGit(remotes, host);
    cleanups.push(() => gitServer.close());
    const provider = new BareGitProvider(remotes);
    if (opts.hostRepos) provider.serverUrl = gitServer.url;

    // Node data dir: mock claude + codex as tool version `mock`, the vibem CLI bundle.
    const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const real = opts.real;
    if (real) {
      // The real CLI (no secrets: hard links of the host's installed versions) and the owner's login (a symlink).
      await rm(join(dataDir.path('tools'), real.provider), { recursive: true, force: true });
      execFileSync('cp', [
        '-al',
        join(real.hostData, 'tools', real.provider),
        join(dataDir.path('tools'), real.provider),
      ]);
      await symlink(join(real.hostData, 'accounts', real.account), join(dataDir.root, 'accounts', real.account));
    }
    for (const tool of real ? [] : ['claude', 'codex']) {
      const dir = join(dataDir.path('tools'), tool, 'mock');
      await mkdir(dir, { recursive: true });
      execFileSync('node', [KIT, dir, tool]);
      await symlink('mock', join(dataDir.path('tools'), tool, 'current'));
    }
    // (Fake) node logins `accounts/<name>/<provider>/`: heartbeats keep the accounts' `nodes[]` in sync with these
    // credential files (cached for minutes, so they must exist before the node starts).
    for (const p of real ? [] : (opts.providers ?? ['codex'])) {
      const creds = join(dataDir.root, 'accounts', `${p}-mock`, p);
      mkdirSync(creds, { recursive: true, mode: 0o700 });
      writeFileSync(join(creds, p === 'claude' ? '.credentials.json' : 'auth.json'), '{"mock":true}\n', {
        mode: 0o600,
      });
    }
    await dataDir.installCli(await cliBundle(join(tmpdir(), `vibem-scn-cli-${process.pid}`)));

    const world = {} as World;
    world.queue = [];
    world.byMode = { dev: 'happy', test: 'happy', merge: 'happy' };
    const processRuntime = new ProcessRuntime({
      root: join(tmp, 'proc'),
      envFor: async (spec: RuntimeSpec) => {
        world.onSessionStart?.(spec);
        const mode = spec.labels?.['vibem.mode'] ?? 'dev';
        const chosen = world.director ? await world.director(spec, mode) : undefined;
        return {
          VIBEM_MOCK_SCENARIO: chosen ?? world.queue.shift() ?? world.byMode[mode] ?? 'happy',
          VIBEM_MOCK_STATE_DIR: join(tmp, 'mock-state'),
          // Mock runs cost fractions of a cent: with the mocks' default 16 % / 12 % window a world's second run measured
          // a "$0.00" 5 h capacity and VM-1655's room check refused the account. 5 % is below the utilization a
          // capacity is measured from (CAPACITY_MIN_UTILIZATION), like a fresh account; the check itself is unchanged.
          VIBEM_MOCK_UTILIZATION: '0.05',
          VIBEM_MOCK_CODEX_USED: '5',
        };
      },
    });
    const runtime: Runtime = real
      ? new DockerRuntime({ defaultLimits: { memoryMb: 1024, cpus: 1, pids: 256 } })
      : processRuntime;
    cleanups.push(() => processRuntime.killAll());

    // Real clock: run times come from the node's reports, and progress detection compares them with event times.
    const db = createMasterDatabase({ path: ':memory:', template: true });
    const redactor = new Redactor();
    const events = new EventBus({ repos: db.repos, transaction: db.transaction, redactor });
    const tokens = new TokenService({ repos: db.repos });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', ...(real ? { VIBEM_NODE_SECRETS_INSECURE: '1' } : {}) }),
      logger: opts.logLines
        ? createLogger({
            level: 'debug',
            redactor,
            destination: { write: (line: string) => void opts.logLines!.push(line) },
          })
        : createLogger({ level: 'silent', redactor }),
      db,
      tokens,
      events,
      redactor,
      git: provider,
      scheduler: true,
      ...(opts.pipelineTargets ? { pipelineTargets: opts.pipelineTargets } : {}),
      ...(opts.fileTranscripts ? { transcripts: new FileTranscriptStore(join(tmp, 'transcripts')) } : {}),
    });
    // The test drives the scheduler; the global switch keeps its own ticks idle.
    const schedulerSwitch = (on: boolean) => {
      const data = (db.repos.config.get()?.data ?? {}) as Record<string, Record<string, unknown>>;
      db.repos.config.put({ ...data, cluster: { ...data.cluster, scheduler: on ? 'on' : 'off' } } as never);
    };
    schedulerSwitch(false);
    const port = await listenOnTestPort((p) => app.listen({ port: p, host }));
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://${host}:${port}`;
    const nodeLog: string[] = [];
    const node = startLocalNode({
      probe: neutralProbe,
      log: (msg: string) => nodeLog.push(msg),
      nodes: app.nodes!,
      url,
      name: 'local',
      dataDir,
      // Real mode: the master is on the docker0 gateway (host-local, not loopback), so secrets go over plain HTTP there.
      env: real ? { VIBEM_RUN_IMAGE: real.image, VIBEM_NODE_SECRETS_INSECURE: '1' } : { VIBEM_RUN_IMAGE: 'process' },
      spoolDir: join(tmp, 'spool'),
      runtime,
      ...(opts.runControl ? { runControl: opts.runControl } : {}),
      ...(opts.hostRuntime && !real ? { hostRuntime: processRuntime } : {}),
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
    // The node agent reports the real host's 1-minute load: under a parallel test suite it often exceeds
    // cores × max_load_per_core and placement would refuse the node (VM-1042). Scenarios test the loop, not
    // admission by load (placement.test.ts covers that), so the check is off here.
    const settings = {
      ...(db.repos.nodes.get(node.node.id)?.settings ?? {}),
      max_load_per_core: 0,
      ...(opts.hostRuntime ? { 'runtime.allow_full_access': true } : {}),
    };
    db.repos.nodes.update(node.node.id, { settings } as never);

    // Sample project: dev/test/merge on the mock model (the provider is the first account's: codex unless `providers`
    // says otherwise, VM-1906), small resources, no network restrictions.
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const profile = real
      ? { model: real.model, effort: 'low', max_run_minutes: 8 }
      : { model: 'mock', effort: 'low', max_run_minutes: 2 };
    db.repos.projects.update(project.id, {
      config_overrides: {
        modes: { dev: profile, test: profile, merge: profile, design: profile },
        resources: real ? { mem_limit_mb: 1024, cpus: 1, pids: 256 } : { mem_limit_mb: 512, cpus: 1, pids: 128 },
        // No MCP servers: their node installs need Docker.
        mcp: { dev: [], test: [], merge: [], design: [] },
        ...opts.config,
      },
    } as never);
    db.repos.repos.create({
      provider_access: true,
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: `${gitServer.url}/demo.git`,
    } as never);
    const accounts = real
      ? [{ provider: real.provider, name: real.account }]
      : (opts.providers ?? ['codex']).map((p) => ({ provider: p, name: `${p}-mock` }));
    // The provider follows the account (VM-1906): the first provider listed gets the runs (pool order = priority).
    for (const [priority, a] of accounts.entries()) {
      const acc = db.repos.accounts.create({ ...a, kind: 'subscription', priority });
      db.repos.accounts.update(acc.id, { nodes: [node.node.id] });
    }
    const owner = tokens.create({ scope: 'owner' }).secret;

    const api = async <T>(method: string, path: string, body?: unknown, token = owner) => {
      const res = await fetch(`${url}/api/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
    };
    const waitForRunStateChange = (runId: string, fromStatus: Run['status'], ms = 60_000): Promise<Run> => {
      const afterSeq = events.lastSeq();
      const current = db.repos.runs.get(runId) as Run | undefined;
      if (!current) return Promise.reject(new Error(`run ${runId} is missing`));
      if (current.status !== fromStatus) return Promise.resolve(current);
      return new Promise<Run>((resolve, reject) => {
        let done = false;
        let off: () => void = () => undefined;
        const timers: { timeout?: ReturnType<typeof setTimeout>; poll?: ReturnType<typeof setInterval> } = {};
        const finish = (result: Run | Error) => {
          if (done) return;
          done = true;
          if (timers.timeout) clearTimeout(timers.timeout);
          if (timers.poll) clearInterval(timers.poll);
          off();
          if (result instanceof Error) reject(result);
          else resolve(result);
        };
        timers.timeout = setTimeout(
          () => finish(new Error(`timed out waiting for run ${runId} to leave ${fromStatus}`)),
          ms,
        );
        const check = () => {
          const run = db.repos.runs.get(runId) as Run | undefined;
          if (run && run.status !== fromStatus) finish(run);
        };
        off = events.subscribe((event) => {
          if (!['run.queued', 'run.started', 'run.idle', 'run.ended'].includes(event.type)) return;
          if ((event.data as { run?: Run }).run?.id === runId) check();
        });
        // Keep a short safety poll for transitions made by test doubles that do not publish on this bus.
        timers.poll = setInterval(check, 50);
        // Recheck after subscribing, then replay events committed in the gap before subscription.
        check();
        for (const event of events.replay(afterSeq, {
          topics: ['run.queued', 'run.started', 'run.idle', 'run.ended'],
        })) {
          if ((event.data as { run?: Run }).run?.id === runId) check();
        }
      });
    };
    const waitEnded = async (id: string, ms = real ? 600_000 : 60_000) => {
      const deadline = Date.now() + ms;
      let run = db.repos.runs.get(id) as Run | undefined;
      while (run && ACTIVE.has(run.status)) run = await waitForRunStateChange(id, run.status, deadline - Date.now());
      // run.ended listeners have queued background work before the state-change waiter resumes.
      await app.runMerges?.settled();
      return db.repos.runs.get(id) as Run;
    };

    Object.assign(world, {
      url,
      dir: tmp,
      nodeLog,
      db,
      project,
      owner,
      node,
      runtime,
      provider,
      bare,
      app,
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
          world.lastPass = await world.scheduler.tick();
          ids = world.lastPass.started.map((s) => s.run);
        } finally {
          schedulerSwitch(false);
        }
        const ended = await Promise.all(ids.map((id) => waitEnded(id)));
        return ended;
      },
      waitEnded,
      waitForRunStateChange,
      runToken: (spec: RuntimeSpec) => spec.secretEnv?.VIBEM_TOKEN ?? spec.env.VIBEM_TOKEN ?? '',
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
