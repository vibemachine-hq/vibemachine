// M2 acceptance core with real Docker and the mock Codex CLI (task 270):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/master/test/run-docker.it.test.ts
// A real master with its in-process node (real DockerRuntime + WorkspaceManager) starts a dev run of a sample project:
// the container from vibemachine-run:dev runs the mock `codex` (tool version `mock` in the node data dir), which edits a
// file and commits; the node pushes `vibem/run-<id>` to the (local bare) remote; transcript and usage are stored.
// Needs vibemachine-run:dev (scripts/run-image-smoke.sh builds it). Containers are memory-capped and removed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
/** Real provider runs (task 270 acceptance; costs a tiny bit of the owner's limits): `VIBEM_IT_REAL=codex,claude`. */
const real = new Set((process.env.VIBEM_IT_REAL ?? '').split(',').filter(Boolean));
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
      logger: createLogger({ level: (process.env.IT_LOG ?? 'silent') as 'silent', redactor: new Redactor() }),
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
    db.repos.repos.create({
      project_id: project.id,
      name: 'workspace',
      role: 'workspace',
      remote: bare,
      provider_access: true,
    } as never);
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
    // Version stamps from the real engine (task 156): image id and the data-dir CLI.
    expect(run.image_digest).toMatch(/^sha256:[0-9a-f]{64}$|@sha256:/);
    expect(run.stamps).toMatchObject({ image: IMAGE, cli_version: 'mock', cli_source: 'tools' });
    // No container is left behind.
    expect(
      execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' }).trim(),
    ).toBe('');
  });
});

/** A sample project with a bare remote, a master and its in-process node with real Docker (task 270). */
async function stack(opts: {
  dataDir: NodeDataDir;
  mode: Record<string, unknown>;
  resources?: Record<string, unknown>;
  /** More project config (e.g. `network`, task 272). */
  config?: Record<string, unknown>;
  /** More node env (e.g. `VIBEM_INTERACTIVE_IDLE_MS`, task 360). */
  nodeEnv?: Record<string, string>;
  /** Runs call the master's API (vibem in the container): listen on all interfaces, runs use the host's LAN IP. */
  reachable?: boolean;
}) {
  const bare = join(tmp, `demo-${Math.random().toString(36).slice(2, 8)}.git`);
  git(tmp, 'init', '--quiet', '--bare', '-b', 'main', bare);
  const seed = `${bare}-seed`;
  git(tmp, 'init', '--quiet', '-b', 'main', seed);
  execFileSync('sh', ['-c', 'echo "# Demo" > "$1/README.md"', 'sh', seed]);
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
  git(seed, 'push', '--quiet', bare, 'main');
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: (process.env.IT_LOG ?? 'silent') as 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  const port = await freeTestPort(3101);
  await app.listen({ port, host: opts.reachable ? '0.0.0.0' : '127.0.0.1' });
  cleanups.push(async () => {
    await app.close();
    db.close();
  });
  const url = `http://127.0.0.1:${port}`;
  const lanIp = opts.reachable
    ? execFileSync('hostname', ['-I'], { encoding: 'utf8' }).trim().split(/\s+/)[0]
    : undefined;
  const local = startLocalNode({
    probe: neutralProbe,
    nodes: app.nodes!,
    url,
    name: 'pi',
    dataDir: opts.dataDir,
    env: {
      VIBEM_RUN_IMAGE: IMAGE,
      ...(lanIp ? { VIBEM_RUN_MASTER_URL: `http://${lanIp}:${port}` } : {}),
      ...opts.nodeEnv,
    },
    spoolDir: join(tmp, `spool-${port}`),
    runtime: new DockerRuntime({ defaultLimits: { memoryMb: 1024, cpus: 1, pids: 256 } }),
    workspace: new WorkspaceManager(join(tmp, `workspaces-${port}`), undefined, { protocols: ['file'] }),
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
      modes: { dev: opts.mode },
      resources: opts.resources ?? { mem_limit_mb: 1024, cpus: 1, pids: 256 },
      ...opts.config,
    },
  } as never);
  db.repos.repos.create({
    project_id: project.id,
    name: 'workspace',
    role: 'workspace',
    remote: bare,
    provider_access: true,
  } as never);
  const task = db.repos.tasks.create({
    project_id: project.id,
    title: 'Add a greeting file',
    description:
      "Create the file src/hello.txt containing exactly the line 'hello VibeMachine', then commit it with the " +
      "message 'feat: add greeting'. Do nothing else and do not run any other commands.",
  } as never);
  const owner = tokens.create({ scope: 'owner' }).secret;
  const start = async () => {
    const res = await fetch(`${url}/api/v1/projects/demo/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'dev', task: task.key }),
    });
    const body = (await res.json()) as { id: string };
    expect(res.status, JSON.stringify(body)).toBe(201);
    cleanups.push(() => {
      const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${body.id}`], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
    });
    await until(() => !['queued', 'starting', 'running'].includes(db.repos.runs.get(body.id)!.status), 280_000);
    return db.repos.runs.get(body.id)!;
  };
  const putSecret = async (name: string, value: string) => {
    const res = await fetch(`${url}/api/v1/secrets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name, value }),
    });
    expect(res.status).toBe(201);
  };
  return { db, app, bare, node: local.node, start, putSecret, url, owner, task };
}

describe.skipIf(!enabled)('run resources in real Docker (task 212)', () => {
  it('a run above its memory limit ends failed with reason oom', { timeout: 240_000 }, async () => {
    const dataDir = new NodeDataDir(join(tmp, 'oom-node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    // The mock agent runs a shell step that keeps allocating memory until the cgroup OOM killer steps in.
    const scenario = JSON.stringify({
      steps: [{ shell: "node -e 'const a=[];for(;;)a.push(Buffer.alloc(1<<24,1))'" }, { text: 'survived' }],
    });
    const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
    const toolDir = join(dataDir.path('tools'), 'codex', 'mock');
    await mkdir(toolDir, { recursive: true });
    execFileSync('node', [kit, toolDir, 'codex', '--scenario', scenario]);
    await symlink('mock', join(dataDir.path('tools'), 'codex', 'current'));
    const t = await stack({
      dataDir,
      mode: { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 3 },
      resources: { limits: { memory_mb: 256, cpus: 1, pids: 256, disk_gb: 5 }, requests: { memory_mb: 128 } },
    });
    const acc = t.db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
    t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
    const run = await t.start();
    expect(run.resources).toEqual({
      limits: { memory_mb: 256, cpus: 1, pids: 256, disk_gb: 5 },
      requests: { memory_mb: 128, cpus: 1, pids: 256, disk_gb: 5 },
    });
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/^oom: the run exceeded its memory limit/);
  });
});

describe.skipIf(!enabled || real.size === 0)('real provider runs in real Docker (task 270 acceptance)', () => {
  it.skipIf(!real.has('codex'))('Codex with the node login codex-pi', { timeout: 300_000 }, async () => {
    // The owner's device login lives in the host node data dir (task 229): `accounts/codex-pi/codex/auth.json`.
    const hostData = new NodeDataDir(join(process.env.HOME ?? '', '.local', 'share', 'vibemachine', 'node'));
    const t = await stack({
      dataDir: hostData,
      mode: { provider: 'codex', model: 'gpt-6-luna', effort: 'low', max_run_minutes: 5 },
    });
    const acc = t.db.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
    t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
    const run = await t.start();
    expect(run.reason).toBe('agent finished');
    expect(run.status).toBe('succeeded');
    expect(git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${run.id}:src/hello.txt`)).toBe('hello VibeMachine');
    expect(run.usage.input).toBeGreaterThan(0);
  });

  it.skipIf(!real.has('claude'))('Claude with the setup-token from the vault', { timeout: 300_000 }, async () => {
    // The token file (0600, one line) is written by the operator from the dev vault and deleted afterwards.
    const tokenFile = process.env.VIBEM_IT_CLAUDE_TOKEN_FILE;
    expect(tokenFile, 'set VIBEM_IT_CLAUDE_TOKEN_FILE').toBeTruthy();
    const dataDir = new NodeDataDir(join(tmp, 'claude-node'), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const t = await stack({
      dataDir,
      mode: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 },
    });
    const value = readFileSync(tokenFile!, 'utf8').trim();
    await t.putSecret('CLAUDE_SETUP_TOKEN', value);
    t.db.repos.accounts.create({
      provider: 'claude',
      name: 'claude-main',
      kind: 'subscription',
      secret: 'CLAUDE_SETUP_TOKEN',
    });
    const run = await t.start();
    expect(run.reason).toBe('agent finished');
    expect(run.status).toBe('succeeded');
    expect(git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${run.id}:src/hello.txt`)).toBe('hello VibeMachine');
    expect(run.usage.output).toBeGreaterThan(0);
  });
});

describe.skipIf(!enabled)('run network policy in real Docker (task 272)', () => {
  /** A mock Codex run whose shell step records which hosts it reached, committed so the pushed branch shows it. */
  async function policyRun(name: string, network: Record<string, unknown>) {
    const dataDir = new NodeDataDir(join(tmp, `${name}-node`), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const probe = (host: string) =>
      `$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://${host}/ || echo blocked)`;
    const scenario = JSON.stringify({
      steps: [
        {
          shell:
            `printf 'example.com=%s\\nexample.org=%s\\n' "${probe('example.com')}" "${probe('example.org')}" > net.txt && ` +
            `git add net.txt && git commit -qm 'test: network probe'`,
        },
        { text: 'probed' },
      ],
    });
    const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
    const toolDir = join(dataDir.path('tools'), 'codex', 'mock');
    await mkdir(toolDir, { recursive: true });
    execFileSync('node', [kit, toolDir, 'codex', '--scenario', scenario]);
    await symlink('mock', join(dataDir.path('tools'), 'codex', 'current'));
    const t = await stack({
      dataDir,
      mode: { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 3 },
      config: { network: { dev: network }, mcp: { dev: [] } },
    });
    const acc = t.db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
    t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
    const run = await t.start();
    expect(run.status, run.reason ?? '').toBe('succeeded');
    const probed = git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${run.id}:net.txt`);
    // The egress sidecar and the run's internal network are gone after the run.
    expect(
      execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' }).trim(),
    ).toBe('');
    expect(
      execFileSync('docker', ['network', 'ls', '-q', '--filter', `name=vibem-run-${run.id.toLowerCase()}`], {
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
    return Object.fromEntries(probed.split('\n').map((l) => l.split('=') as [string, string]));
  }

  it('policy none: no internet host is reachable, the run still succeeds', { timeout: 300_000 }, async () => {
    const r = await policyRun('none', { policy: 'none', allow: [] });
    expect(r['example.com']).not.toMatch(/^[23]\d\d$/);
    expect(r['example.org']).not.toMatch(/^[23]\d\d$/);
  });

  it('policy allowlist: listed hosts only', { timeout: 300_000 }, async () => {
    const r = await policyRun('allow', { policy: 'allowlist', allow: ['example.com'] });
    expect(r['example.com']).toMatch(/^[23]\d\d$/);
    expect(r['example.org']).not.toMatch(/^[23]\d\d$/);
  });
});

describe.skipIf(!enabled)('run MCP servers reach the provider CLI in real Docker (task 292)', () => {
  /**
   * A mock run whose scenario commits `{{mcp}}` (the servers the CLI was given, `name!missing:VAR` when their env
   * did not resolve) to `mcp.txt`. Server `probe` needs a vault secret, `nosecret` one that is not in the vault.
   */
  async function mcpRun(provider: 'codex' | 'claude') {
    const dataDir = new NodeDataDir(join(tmp, `mcp-${provider}-node`), { homes: [join(tmp, 'home')] });
    await dataDir.init();
    const scenario = JSON.stringify({
      steps: [{ shell: "printf '%s' '{{mcp}}' > mcp.txt && git add mcp.txt && git commit -qm 'test: mcp'" }, 'ok'],
    });
    const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
    const toolDir = join(dataDir.path('tools'), provider, 'mock');
    await mkdir(toolDir, { recursive: true });
    execFileSync('node', [kit, toolDir, provider, '--scenario', scenario]);
    await symlink('mock', join(dataDir.path('tools'), provider, 'current'));
    const t = await stack({
      dataDir,
      mode: { provider, model: provider === 'codex' ? 'mock' : 'claude-haiku-5-5', effort: 'low', max_run_minutes: 3 },
      config: { mcp: { dev: ['probe', 'nosecret'] } },
    });
    for (const [name, secret] of [
      ['probe', 'MCP_IT_TOKEN'],
      ['nosecret', 'MCP_IT_ABSENT'],
    ] as const) {
      t.db.repos.mcpCatalog.upsert({
        name,
        transport: 'stdio',
        command: 'true',
        providers: ['claude', 'codex'],
        env: { PROBE_TOKEN: `{{secret:${secret}}}` },
      });
    }
    await t.putSecret('MCP_IT_TOKEN', 'mcp-it-secret-value');
    if (provider === 'codex') {
      const acc = t.db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
    } else {
      await t.putSecret('CLAUDE_SETUP_TOKEN', 'sk-ant-oat01-mock-not-real');
      t.db.repos.accounts.create({
        provider: 'claude',
        name: 'claude-mock',
        kind: 'subscription',
        secret: 'CLAUDE_SETUP_TOKEN',
      });
    }
    const run = await t.start();
    expect(run.status, run.reason ?? '').toBe('succeeded');
    return git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${run.id}:mcp.txt`);
  }

  it(
    'codex: -c mcp_servers with the secret env resolved; a server without its secret is skipped',
    {
      timeout: 300_000,
    },
    async () => {
      expect(await mcpRun('codex')).toBe('probe');
    },
  );

  it('claude: --mcp-config with the secret env resolved', { timeout: 300_000 }, async () => {
    expect(await mcpRun('claude')).toBe('probe');
  });
});

describe.skipIf(!enabled)('an interactive chat in real Docker with the mock Claude CLI (tasks 359, 360)', () => {
  it.each(['node-login', 'vault'] as const)(
    '%s account: answers two messages, goes idle keeping its worktree, and resumes there',
    { timeout: 300_000 },
    async (kind) => {
      const dataDir = new NodeDataDir(join(tmp, `chat-node-${kind}`), { homes: [join(tmp, 'home')] });
      await dataDir.init();
      const scenario = JSON.stringify({
        turns: [
          { steps: [{ shell: 'echo one > turn1.txt' }, 'answer one'] },
          { steps: ['answer two'] },
          { steps: [{ shell: 'test -f turn1.txt && echo kept > turn3.txt' }, 'answer three'] },
        ],
      });
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'claude', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'claude', '--scenario', scenario]);
      await symlink('mock', join(dataDir.path('tools'), 'claude', 'current'));
      const t = await stack({
        dataDir,
        mode: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 },
        nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '4000' },
      });
      // Claude (and the mock) keep the session history in their config dir: a node login's is persistent, a vault
      // account gets one in the kept session dir for interactive sessions (task 404).
      if (kind === 'node-login') {
        await mkdir(join(dataDir.path('accounts'), 'claude-mock', 'claude'), { recursive: true });
        await writeFile(join(dataDir.path('accounts'), 'claude-mock', 'claude', '.credentials.json'), '{}');
        const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
        t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      } else {
        await t.putSecret('CLAUDE_SETUP_TOKEN', 'sk-ant-oat01-mock-not-real');
        t.db.repos.accounts.create({
          provider: 'claude',
          name: 'claude-vault',
          kind: 'subscription',
          secret: 'CLAUDE_SETUP_TOKEN',
        });
      }
      const project = t.db.repos.projects.getBySlug('demo')!;
      const run = await t.app.runs!.start(project, {}, 'owner', { interactive: { mode: 'chat', message: 'first' } });
      cleanups.push(() => {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      });
      const answers = () =>
        t.app
          .transcripts!.read(run.id, { limit: 1000 })
          .items.flatMap((i) => (i as { events: { kind: string; summary?: string }[] }).events)
          .filter((e) => e.kind === 'result')
          .map((e) => e.summary ?? '');
      const say = async (text: string) => {
        const res = await fetch(`${t.url}/api/v1/runs/${run.id}/input`, {
          method: 'POST',
          headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        const body = (await res.json()) as { status: string };
        expect(res.status, JSON.stringify(body)).toBe(200);
        return body;
      };
      await until(() => answers().length === 1, 120_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(run.id)!;
        const raw = t.app
          .transcripts!.read(run.id, { limit: 50, format: 'raw' })
          .items.map((i) => (i as { line: string }).line);
        throw new Error(`${e.message}: ${r.status} ${r.reason} ${JSON.stringify(raw).slice(0, 1500)}`);
      });
      await say('second');
      await until(() => answers().length === 2, 60_000);
      await until(() => t.db.repos.runs.get(run.id)!.status === 'idle', 60_000);
      const session = t.db.repos.runs.get(run.id)!.session_ref;
      expect(session).toBeTruthy();
      expect((await say('third')).status).toBe('starting');
      await until(() => answers().length === 3, 120_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(run.id)!;
        const raw = t.app
          .transcripts!.read(run.id, { limit: 100, format: 'raw' })
          .items.map((i) => (i as { line: string }).line);
        throw new Error(`${e.message}: ${r.status} ${r.reason} ${JSON.stringify(raw.slice(-8)).slice(0, 2500)}`);
      });
      expect(answers()).toEqual([
        expect.stringContaining('answer one'),
        expect.stringContaining('answer two'),
        expect.stringContaining('answer three'),
      ]);
      // Same provider session, and the third turn saw the first turn's file: the worktree was kept while idle.
      expect(t.db.repos.runs.get(run.id)!.session_ref).toBe(session);
      const shell = t.app
        .transcripts!.read(run.id, { limit: 1000, format: 'raw' })
        .items.map((i) => (i as { line: string }).line)
        .join('\n');
      expect(shell).not.toMatch(/No conversation found/);
      const kept = execFileSync('sh', ['-c', `cat ${tmp}/workspaces-*/demo/sessions/${run.id}/ws/turn3.txt`], {
        encoding: 'utf8',
      }).trim();
      expect(kept).toBe('kept');
      await until(() => t.db.repos.runs.get(run.id)!.status === 'idle', 60_000);
      const stop = await fetch(`${t.url}/api/v1/runs/${run.id}/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(((await stop.json()) as { status: string }).status).toBe('stopped');
      // Nothing the chat left uncommitted is lost (task 501): each time it went idle the node committed the leftovers
      // as WIP on the chat branch and pushed them; ending the idle chat merges what it pushed.
      const branch = `vibem/chat-${run.id}`;
      expect(git(tmp, '--git-dir', t.bare, 'show', `${branch}:turn1.txt`)).toBe('one');
      expect(git(tmp, '--git-dir', t.bare, 'show', `${branch}:turn3.txt`)).toBe('kept');
      const short = run.id.slice(-8).toLowerCase();
      expect(git(tmp, '--git-dir', t.bare, 'log', '--format=%s', branch).split('\n').slice(0, 2)).toEqual([
        `WIP from chat ${short} 2`,
        `WIP from chat ${short} 1`,
      ]);
      // The run records the pushed branch: that is what the merge on its end picks up (no git provider here).
      expect(t.db.repos.runs.get(run.id)!.branches).toEqual({ workspace: branch });
    },
  );
});

describe.skipIf(!enabled)('a Codex chat in real Docker with the mock Codex CLI (tasks 450, 523)', () => {
  it(
    'each answered message leaves it idle with the turn committed and pushed; the next message resumes the session',
    { timeout: 300_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'codex-chat-node'), { homes: [join(tmp, 'home')] });
      await dataDir.init();
      const scenario = JSON.stringify({
        turns: [
          { steps: [{ shell: 'echo one > turn1.txt' }, 'answer one'] },
          { steps: [{ shell: 'test -f turn1.txt && echo kept > turn2.txt' }, 'answer two'] },
        ],
      });
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'codex', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'codex', '--scenario', scenario]);
      await symlink('mock', join(dataDir.path('tools'), 'codex', 'current'));
      const t = await stack({
        dataDir,
        mode: { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 5 },
      });
      await mkdir(join(dataDir.path('accounts'), 'codex-mock', 'codex'), { recursive: true });
      await writeFile(join(dataDir.path('accounts'), 'codex-mock', 'codex', 'auth.json'), '{}');
      const acc = t.db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      const project = t.db.repos.projects.getBySlug('demo')!;
      const run = await t.app.runs!.start(project, {}, 'owner', { interactive: { mode: 'chat', message: 'first' } });
      cleanups.push(() => {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      });
      const branch = `vibem/chat-${run.id}`;
      const show = (path: string) => {
        try {
          return git(tmp, '--git-dir', t.bare, 'show', `${branch}:${path}`);
        } catch {
          return null;
        }
      };
      const idle = async () =>
        until(() => t.db.repos.runs.get(run.id)!.status === 'idle', 120_000).catch((e: Error) => {
          const r = t.db.repos.runs.get(run.id)!;
          throw new Error(`${e.message}: ${r.status} ${r.reason}`);
        });
      await idle();
      expect(t.db.repos.runs.get(run.id)!.reason).toContain('answered');
      expect(show('turn1.txt')).toBe('one');
      const res = await fetch(`${t.url}/api/v1/runs/${run.id}/input`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'second' }),
      });
      expect(res.status).toBe(200);
      await until(() => t.db.repos.runs.get(run.id)!.status !== 'idle', 30_000);
      await idle();
      expect(show('turn2.txt')).toBe('kept');
      const short = run.id.slice(-8).toLowerCase();
      expect(git(tmp, '--git-dir', t.bare, 'log', '--format=%s', branch).split('\n').slice(0, 2)).toEqual([
        `WIP from chat ${short} 2`,
        `WIP from chat ${short} 1`,
      ]);
      // No helper container is left behind.
      expect(
        execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' }).trim(),
      ).toBe('');
    },
  );
});

describe.skipIf(!enabled)('the project controller in real Docker with the mock Claude CLI (task 76)', () => {
  it(
    'a message starts it; inside the container vibem acts with the controller scope of its project only',
    {
      timeout: 300_000,
    },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'controller-node'), { homes: [join(tmp, 'home')] });
      await dataDir.init();
      // Turn 1: create a milestone + task and change config through the vibem CLI in the run image; refused actions
      // (another project, owner-only secrets) leave their exit codes in files of the kept worktree. Turn 2: a marker.
      const scenario = JSON.stringify({
        turns: [
          {
            steps: [
              {
                shell:
                  'vibem milestone add "Ship v1" > ms.txt 2>&1; echo $? >> ms.txt; ' +
                  'vibem task add "Write the docs" > task.txt 2>&1; echo $? >> task.txt; ' +
                  'vibem config set schedule.timezone Europe/Lisbon > cfg.txt 2>&1; echo $? >> cfg.txt; ' +
                  'vibem task add "Sneaky" -p other > other.txt 2>&1; echo $? >> other.txt; ' +
                  'vibem secret ls > secret.txt 2>&1; echo $? >> secret.txt',
              },
              'controller turn one',
            ],
          },
          { steps: ['controller turn two'] },
        ],
      });
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'claude', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'claude', '--scenario', scenario]);
      await symlink('mock', join(dataDir.path('tools'), 'claude', 'current'));
      const t = await stack({
        dataDir,
        mode: { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 },
        reachable: true,
      });
      await mkdir(join(dataDir.path('accounts'), 'claude-mock', 'claude'), { recursive: true });
      await writeFile(join(dataDir.path('accounts'), 'claude-mock', 'claude', '.credentials.json'), '{}');
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      const project = t.db.repos.projects.getBySlug('demo')!;
      const other = t.db.repos.projects.create({ slug: 'other', name: 'Other' });

      const say = async (text: string) => {
        const res = await fetch(`${t.url}/api/v1/projects/demo/controller`, {
          method: 'POST',
          headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        const body = (await res.json()) as { id: string; mode: string; status: string };
        expect(res.status, JSON.stringify(body)).toBeLessThan(300);
        return body;
      };
      const run = await say('Plan the first milestone');
      expect(run.mode).toBe('controller');
      cleanups.push(() => {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      });
      const answers = () =>
        t.app
          .transcripts!.read(run.id, { limit: 1000 })
          .items.flatMap((i) => (i as { events: { kind: string; summary?: string }[] }).events)
          .filter((e) => e.kind === 'result')
          .map((e) => e.summary ?? '');
      await until(() => answers().length === 1, 120_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(run.id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      const ws = (f: string) =>
        execFileSync('sh', ['-c', `cat ${tmp}/workspaces-*/demo/sessions/${run.id}/ws/${f}`], {
          encoding: 'utf8',
        }).trim();
      const exit = (f: string) => ws(f).split('\n').at(-1);
      expect(exit('ms.txt'), ws('ms.txt')).toBe('0');
      expect(exit('task.txt'), ws('task.txt')).toBe('0');
      expect(exit('cfg.txt'), ws('cfg.txt')).toBe('0');
      expect(exit('other.txt'), ws('other.txt')).not.toBe('0');
      expect(exit('secret.txt'), ws('secret.txt')).not.toBe('0');
      expect(t.db.repos.milestones.list(project.id).map((m) => m.title)).toContain('Ship v1');
      const titles = (pid: string) => t.db.repos.tasks.list(pid);
      expect(titles(project.id).map((x) => x.title)).toContain('Write the docs');
      expect(titles(other.id).map((x) => x.title)).not.toContain('Sneaky');
      const cfg = t.db.repos.projects.get(project.id)!.config_overrides as { schedule?: { timezone?: string } };
      expect(cfg.schedule?.timezone).toBe('Europe/Lisbon');
      // The pinned session: GET shows it, the next message goes to the same run.
      const shown = await fetch(`${t.url}/api/v1/projects/demo/controller`, {
        headers: { authorization: `Bearer ${t.owner}` },
      });
      expect(((await shown.json()) as { id: string }).id).toBe(run.id);
      expect((await say('And now?')).id).toBe(run.id);
      await until(() => answers().length === 2, 60_000);
      expect(answers()[1]).toContain('controller turn two');
      const stop = await fetch(`${t.url}/api/v1/runs/${run.id}/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(stop.status).toBeLessThan(300);
      await until(() => !['running', 'idle', 'starting'].includes(t.db.repos.runs.get(run.id)!.status), 60_000);
      // The session token died with the session.
      expect(t.db.repos.apiTokens.list().filter((x) => x.name === `run ${run.id}`)).toEqual([]);
    },
  );
});

describe.skipIf(!enabled)('the global controller in real Docker with the mock Claude CLI (tasks 77, 79)', () => {
  it(
    'a message starts it in the repo-less internal project; vibem inside acts as controller:global; discuss reaches it',
    {
      timeout: 300_000,
    },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'global-node'), { homes: [join(tmp, 'home-g')] });
      await dataDir.init();
      // Turn 1: create a project and work in it, list nodes and projects; owner-only commands are refused. Turn 2 (an
      // inbox item handed over by Discuss) echoes the prompt it received.
      const scenario = JSON.stringify({
        turns: [
          {
            steps: [
              {
                shell:
                  'env | grep -c "^VIBEM_PROJECT=" > envp.txt; ' +
                  'vibem project new "Habit Tracker" > new.txt 2>&1; echo $? >> new.txt; ' +
                  'vibem task add "Sketch the reminder flow" -p habit-tracker > task.txt 2>&1; echo $? >> task.txt; ' +
                  'vibem project ls > projects.txt 2>&1; echo $? >> projects.txt; ' +
                  'vibem node ls > nodes.txt 2>&1; echo $? >> nodes.txt; ' +
                  'vibem secret ls > secret.txt 2>&1; echo $? >> secret.txt; ' +
                  'vibem token ls > token.txt 2>&1; echo $? >> token.txt',
              },
              'global turn one',
            ],
          },
          { steps: ['global turn two: {{prompt}}'] },
        ],
      });
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'claude', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'claude', '--scenario', scenario]);
      await symlink('mock', join(dataDir.path('tools'), 'claude', 'current'));
      const mode = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 } as const;
      const t = await stack({ dataDir, mode, reachable: true });
      // The internal project takes the global config (it has no overrides of its own).
      t.db.repos.config.put({
        modes: { dev: mode },
        resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
      } as never);
      await mkdir(join(dataDir.path('accounts'), 'claude-mock', 'claude'), { recursive: true });
      await writeFile(join(dataDir.path('accounts'), 'claude-mock', 'claude', '.credentials.json'), '{}');
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });

      // A repo-hosting provider (builtin, Gitea) gives the internal project a workspace repo; an owner-bound local
      // remote stands in for it here. The repo-less case (provider `none`) is the test below (task 428).
      const gbare = join(tmp, 'global-ws.git');
      git(tmp, 'clone', '--quiet', '--bare', t.bare, gbare);
      const gp = t.db.repos.projects.create({
        slug: 'global-controller',
        name: 'Global controller',
        internal: true,
      } as never);
      t.db.repos.repos.create({
        project_id: gp.id,
        name: 'workspace',
        role: 'workspace',
        remote: gbare,
        provider_access: true,
      } as never);

      const api = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${t.url}/api/v1${path}`, {
          method,
          headers: {
            authorization: `Bearer ${t.owner}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };
      const started = await api('POST', '/controller', { text: 'I want a small habit tracker app' });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = started.body.id as string;
      cleanups.push(() => {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${runId}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      });
      const internal = t.db.repos.projects.list().find((p) => p.internal)!;
      expect(started.body.project_id).toBe(internal.id);
      const answers = () =>
        t.app
          .transcripts!.read(runId, { limit: 1000 })
          .items.flatMap((i) => (i as { events: { kind: string; summary?: string }[] }).events)
          .filter((e) => e.kind === 'result')
          .map((e) => e.summary ?? '');
      await until(() => answers().length === 1, 120_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(runId)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      const wsDir = execFileSync('sh', ['-c', `ls -d ${tmp}/workspaces-*/*/sessions/${runId}/ws`], {
        encoding: 'utf8',
      }).trim();
      const ws = (f: string) => readFileSync(join(wsDir, f), 'utf8').trim();
      const exit = (f: string) => ws(f).split('\n').at(-1);
      expect(ws('envp.txt')).toBe('0');
      expect(exit('new.txt'), ws('new.txt')).toBe('0');
      expect(exit('task.txt'), ws('task.txt')).toBe('0');
      expect(exit('projects.txt'), ws('projects.txt')).toBe('0');
      expect(ws('projects.txt')).toContain('habit-tracker');
      expect(ws('projects.txt')).toContain('demo');
      expect(exit('nodes.txt'), ws('nodes.txt')).toBe('0');
      expect(ws('nodes.txt')).toContain('pi');
      expect(exit('secret.txt'), ws('secret.txt')).not.toBe('0');
      expect(exit('token.txt'), ws('token.txt')).not.toBe('0');
      const habit = t.db.repos.projects.getBySlug('habit-tracker')!;
      expect(t.db.repos.tasks.list(habit.id).map((x) => x.title)).toContain('Sketch the reminder flow');
      // Discuss a global inbox item: it arrives in the same session as the next turn.
      await until(() => t.db.repos.runs.get(runId)!.status === 'idle' || answers().length === 1, 60_000);
      const item = await api('POST', '/inbox', {
        type: 'question',
        title: 'Which node hosts the habit tracker?',
        options: [
          { key: 'pi5', label: 'pi5-master', default: true },
          { key: 'x86', label: 'x86-box' },
        ],
      });
      expect(item.status, JSON.stringify(item.body)).toBe(201);
      const discussed = await api('POST', `/inbox/${item.body.id as string}/discuss`);
      expect(discussed.body).toEqual({ ok: true, run_id: runId });
      await until(() => answers().length === 2, 60_000);
      expect(answers()[1]).toContain('global turn two');
      expect(answers()[1]).toContain('Which node hosts the habit tracker?');
      const stop = await api('POST', `/runs/${runId}/stop`, {});
      expect(stop.status).toBeLessThan(300);
      await until(() => !['running', 'idle', 'starting'].includes(t.db.repos.runs.get(runId)!.status), 60_000);
      expect(t.db.repos.apiTokens.list().filter((x) => x.name === `run ${runId}`)).toEqual([]);
    },
  );

  // Task 428: on a master whose git provider hosts no repos (`none`) the internal project has no workspace repo
  // (GlobalController.ensure drops it); the node gives the session a local scratch workspace instead.
  it(
    'task 428: without a repo-hosting provider the global controller session still starts',
    { timeout: 120_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'global-norepo-node'), { homes: [join(tmp, 'home-g2')] });
      await dataDir.init();
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'claude', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'claude', '--scenario', JSON.stringify({ turns: [{ steps: ['ready'] }] })]);
      await symlink('mock', join(dataDir.path('tools'), 'claude', 'current'));
      const mode = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 } as const;
      const t = await stack({ dataDir, mode, reachable: true });
      t.db.repos.config.put({ modes: { dev: mode }, resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 } } as never);
      await mkdir(join(dataDir.path('accounts'), 'claude-mock', 'claude'), { recursive: true });
      await writeFile(join(dataDir.path('accounts'), 'claude-mock', 'claude', '.credentials.json'), '{}');
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      const res = await fetch(`${t.url}/api/v1/controller`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      });
      const run = (await res.json()) as { id: string };
      expect(res.status, JSON.stringify(run)).toBeLessThan(300);
      cleanups.push(() => {
        const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${run.id}`], { encoding: 'utf8' })
          .split('\n')
          .filter(Boolean);
        if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
      });
      await until(() => !['queued', 'starting'].includes(t.db.repos.runs.get(run.id)!.status), 90_000);
      const r = t.db.repos.runs.get(run.id)!;
      expect(`${r.status} ${r.reason}`).not.toMatch(/^failed/);
      // The agent answered from its scratch workspace.
      const answered = () =>
        t.app
          .transcripts!.read(run.id, { limit: 1000 })
          .items.flatMap((i) => (i as { events: { kind: string; summary?: string }[] }).events)
          .some((e) => e.kind === 'result' && (e.summary ?? '').includes('ready'));
      await until(answered, 60_000).catch((e: Error) => {
        const now = t.db.repos.runs.get(run.id)!;
        throw new Error(`${e.message}: ${now.status} ${now.reason}`);
      });
      await fetch(`${t.url}/api/v1/runs/${run.id}/stop`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
        body: '{}',
      });
    },
  );
});

/** Installs the mock Claude CLI with `scenario` as tool version `mock` and binds a node-login account to the node. */
async function mockClaude(dataDir: NodeDataDir, scenario: unknown) {
  const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
  const toolDir = join(dataDir.path('tools'), 'claude', 'mock');
  await mkdir(toolDir, { recursive: true });
  execFileSync('node', [kit, toolDir, 'claude', '--scenario', JSON.stringify(scenario)]);
  await symlink('mock', join(dataDir.path('tools'), 'claude', 'current'));
  await mkdir(join(dataDir.path('accounts'), 'claude-mock', 'claude'), { recursive: true });
  await writeFile(join(dataDir.path('accounts'), 'claude-mock', 'claude', '.credentials.json'), '{}');
}

function removeRunContainers(runId: string) {
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.run=${runId}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
}

// Test session 42: tasks 80 and 81 were only covered with the fake runtime; these run them in real Docker.
describe.skipIf(!enabled)('manual chats and takeover in real Docker with the mock Claude CLI (tasks 80, 81)', () => {
  const mode = { provider: 'claude', model: 'claude-haiku-5-5', effort: 'low', max_run_minutes: 5 } as const;
  const api = async (t: { url: string; owner: string }, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${t.url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${t.owner}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  };

  it(
    'task 439: a workshop chat that changes files without committing gets them auto-committed and pushed',
    { timeout: 300_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'chat439-node'), { homes: [join(tmp, 'home-c439')] });
      await dataDir.init();
      await mockClaude(dataDir, {
        turns: [{ steps: [{ write: { path: 'tv/notes.md', content: 'disabled 12 packages\n' } }, 'w1'] }],
      });
      const t = await stack({ dataDir, mode, nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '3000' } });
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      t.db.repos.projects.update(t.db.repos.projects.getBySlug('demo')!.id, { kind: 'workshop' });
      const res = await api(t, 'POST', '/projects/demo/chats', { text: 'clean up the TV' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body.id as string;
      cleanups.push(() => removeRunContainers(id));
      await until(() => t.db.repos.runs.get(id)!.status === 'idle', 150_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      await until(() => {
        try {
          return git(tmp, '--git-dir', t.bare, 'show', `vibem/chat-${id}:tv/notes.md`) === 'disabled 12 packages';
        } catch {
          return false;
        }
      }, 30_000);
      expect(git(tmp, '--git-dir', t.bare, 'log', '-1', '--format=%s|%an|%b', `vibem/chat-${id}`)).toBe(
        'Workshop chat turn 1|VibeMachine agent|tv/notes.md',
      );
    },
  );

  // Test session 43: tasks 439 + 440 end to end — every turn of a workshop chat is auto-committed, ending the chat
  // writes its generated summary to memory and the next chat's opening prompt carries it ('Earlier chats').
  it(
    'tasks 439/440: two workshop chat turns → two auto-commits; the ended chat summary reaches the next chat prompt',
    { timeout: 420_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'chat440-node'), { homes: [join(tmp, 'home-c440')] });
      await dataDir.init();
      await mockClaude(dataDir, {
        turns: [
          // First: the second chat's prompt also mentions the printer (its 'Earlier chats' section).
          { match: 'set up the scanner', steps: [{ write: { path: 'prompt.txt', content: '{{prompt}}' } }, 'saw it'] },
          { match: 'printer', steps: [{ write: { path: 'printer.md', content: 'ip 10.0.0.9\n' } }, 'noted the IP'] },
          { match: 'driver', steps: [{ write: { path: 'driver.md', content: 'cups ok\n' } }, 'driver installed'] },
        ],
      });
      const t = await stack({ dataDir, mode, nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '3000' } });
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      const project = t.db.repos.projects.getBySlug('demo')!;
      t.db.repos.projects.update(project.id, { kind: 'workshop' });
      const waitIdle = (id: string) =>
        until(() => t.db.repos.runs.get(id)!.status === 'idle', 150_000).catch((e: Error) => {
          const r = t.db.repos.runs.get(id)!;
          throw new Error(`${e.message}: ${r.status} ${r.reason}`);
        });
      const show = (ref: string) => {
        try {
          return git(tmp, '--git-dir', t.bare, 'show', ref);
        } catch {
          return '';
        }
      };
      const first = await api(t, 'POST', '/projects/demo/chats', { text: 'find the printer address' });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const id1 = first.body.id as string;
      cleanups.push(() => removeRunContainers(id1));
      await waitIdle(id1);
      await until(() => show(`vibem/chat-${id1}:printer.md`) === 'ip 10.0.0.9', 30_000);
      const say = await api(t, 'POST', `/runs/${id1}/input`, { text: 'now install the driver' });
      expect(say.status, JSON.stringify(say.body)).toBe(200);
      await until(() => show(`vibem/chat-${id1}:driver.md`) === 'cups ok', 150_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id1)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      const subjects = git(tmp, '--git-dir', t.bare, 'log', '--format=%s', `main..vibem/chat-${id1}`).split('\n');
      // Two auto-commits, one per turn; the resumed session continues the numbering (task 448).
      expect(subjects).toEqual(['Workshop chat turn 2', 'Workshop chat turn 1']);
      await waitIdle(id1);
      expect((await api(t, 'POST', `/runs/${id1}/stop`, {})).status).toBe(200);
      await until(() => !['idle', 'running', 'starting'].includes(t.db.repos.runs.get(id1)!.status), 60_000);
      // The generated chat summary (task 440).
      let summary: { title: string; body: string; tags: string[] } | undefined;
      const end = Date.now() + 30_000;
      while (!summary && Date.now() < end) {
        const mem = await api(t, 'GET', `/projects/demo/memory?kind=run_summary&tag=run:${id1}`);
        summary = ((mem.body.items ?? []) as (typeof summary)[])[0];
        if (!summary) await new Promise((r) => setTimeout(r, 500));
      }
      expect(summary, 'no run_summary for the ended chat').toBeDefined();
      expect(summary!.tags).toEqual(expect.arrayContaining(['chat', 'workshop', 'generated']));
      expect(summary!.title).toContain('find the printer address');
      expect(summary!.body).toContain('now install the driver');
      expect(summary!.body).toContain('driver installed');
      // The next chat's opening prompt carries it.
      const second = await api(t, 'POST', '/projects/demo/chats', { text: 'set up the scanner' });
      expect(second.status, JSON.stringify(second.body)).toBe(201);
      const id2 = second.body.id as string;
      cleanups.push(() => removeRunContainers(id2));
      await waitIdle(id2);
      await until(() => show(`vibem/chat-${id2}:prompt.txt`) !== '', 30_000);
      const prompt = show(`vibem/chat-${id2}:prompt.txt`);
      expect(prompt).toContain('## Earlier chats in this workshop');
      expect(prompt).toContain('find the printer address');
      await api(t, 'POST', `/runs/${id2}/stop`, {});
      await until(() => !['idle', 'running', 'starting'].includes(t.db.repos.runs.get(id2)!.status), 60_000);
    },
  );

  it(
    'task 80: a chat commits on vibem/chat-<id> (pushed when idle); ending the idle chat merges it into main',
    { timeout: 300_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'chat80-node'), { homes: [join(tmp, 'home-c80')] });
      await dataDir.init();
      await mockClaude(dataDir, {
        turns: [
          { steps: [{ write: { path: 'chat.txt', content: 'from the chat\n' } }, { commit: 'feat: chat edit' }, 'c1'] },
          { steps: ['c2'] },
        ],
      });
      const t = await stack({ dataDir, mode, nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '3000' } });
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      // A generic remote (own vault credential, task 332) is merged on the run's node (task 333); the plain bare
      // remote has no http(s) URL, so that merge reports an error — enough to see it is attempted into main.
      await t.putSecret('DEMO_REPO_CRED', 'it:not-a-real-secret');
      const repo = t.db.repos.repos.list(t.db.repos.projects.getBySlug('demo')!.id)[0]!;
      t.db.repos.repos.update(repo.id, { credential: 'DEMO_REPO_CRED' } as never);
      const res = await api(t, 'POST', '/projects/demo/chats', { text: 'please edit' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body.id as string;
      expect(res.body.mode).toBe('chat');
      cleanups.push(() => removeRunContainers(id));
      await until(() => t.db.repos.runs.get(id)!.status === 'idle', 150_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      // Idle: the container is gone, the branch with the chat's commit was pushed, main is untouched.
      expect(execFileSync('docker', ['ps', '-q', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' })).toBe('');
      await until(() => {
        try {
          return git(tmp, '--git-dir', t.bare, 'show', `vibem/chat-${id}:chat.txt`) === 'from the chat';
        } catch {
          return false;
        }
      }, 30_000);
      expect(() => git(tmp, '--git-dir', t.bare, 'show', 'main:chat.txt')).toThrow();
      const stop = await api(t, 'POST', `/runs/${id}/stop`, {});
      expect(stop.status, JSON.stringify(stop.body)).toBe(200);
      await until(() => !['idle', 'running', 'starting'].includes(t.db.repos.runs.get(id)!.status), 60_000);
      expect(t.db.repos.runs.get(id)!.status).toBe('stopped');
      // The merge into main is attempted once the idle chat ends (task 80). This in-memory master has no
      // repo-hosting provider and a plain bare remote, so the merge itself is reported as failed here; the merge
      // mechanism is shared with runs (verified with the builtin provider and a real Gitea in earlier sessions).
      const merges = async () => {
        const res = await api(t, 'GET', '/activity?limit=200');
        return ((res.body.items ?? []) as { type: string; run_id?: string; summary?: string }[]).filter(
          (e) => e.run_id === id && e.type.startsWith('run.merge'),
        );
      };
      const end = Date.now() + 30_000;
      let seen: { type: string; summary?: string }[] = [];
      while (Date.now() < end && seen.length === 0) {
        seen = await merges();
        if (!seen.length) await new Promise((r) => setTimeout(r, 500));
      }
      expect(seen.map((e) => `${e.type} ${e.summary}`).join(' | ')).toMatch(/run\.merge\S* .*main/);
    },
  );

  it(
    'task 81: takeover keeps the provider session, input resumes it, release ends it with both commits pushed',
    { timeout: 300_000 },
    async () => {
      const dataDir = new NodeDataDir(join(tmp, 'takeover81-node'), { homes: [join(tmp, 'home-t81')] });
      await dataDir.init();
      await mockClaude(dataDir, {
        turns: [
          {
            steps: [
              { write: { path: 'one.txt', content: 'one\n' } },
              { commit: 'feat: one' },
              { shell: 'touch /tmp/vibem-it-busy' },
              { delay: 120000 },
              'never reached',
            ],
          },
          {
            match: 'carry on',
            steps: [
              { shell: 'test -f one.txt && echo kept > two.txt' },
              { commit: 'feat: two' },
              'resumed by the owner',
            ],
          },
        ],
      });
      const t = await stack({ dataDir, mode, nodeEnv: { VIBEM_INTERACTIVE_IDLE_MS: '3000' } });
      const acc = t.db.repos.accounts.create({ provider: 'claude', name: 'claude-mock', kind: 'subscription' });
      t.db.repos.accounts.update(acc.id, { nodes: [t.node.id] });
      const res = await api(t, 'POST', '/projects/demo/runs', { mode: 'dev', task: t.task.key });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body.id as string;
      cleanups.push(() => removeRunContainers(id));
      // Running with a provider session, past the first commit (the mock is inside its long delay).
      const transcript = () =>
        t.app
          .transcripts!.read(id, { limit: 1000, format: 'raw' })
          .items.map((i) => (i as { line: string }).line)
          .join('\n');
      await until(() => {
        const r = t.db.repos.runs.get(id)!;
        return r.status === 'running' && !!r.session_ref && transcript().includes('vibem-it-busy');
      }, 150_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason} session=${r.session_ref}`);
      });
      const session = t.db.repos.runs.get(id)!.session_ref;
      const take = await api(t, 'POST', `/runs/${id}/takeover`, {});
      expect(take.status, JSON.stringify(take.body)).toBe(200);
      await until(() => t.db.repos.runs.get(id)!.status === 'idle', 60_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason}`);
      });
      const idle = t.db.repos.runs.get(id)! as unknown as { takeover: boolean | number; session_ref: string };
      expect(Boolean(idle.takeover)).toBe(true);
      expect(idle.session_ref).toBe(session);
      expect(execFileSync('docker', ['ps', '-q', '--filter', `label=vibem.run=${id}`], { encoding: 'utf8' })).toBe('');
      // A second takeover is idempotent (service.takeover returns the taken-over run).
      expect((await api(t, 'POST', `/runs/${id}/takeover`, {})).status).toBe(200);
      const say = await api(t, 'POST', `/runs/${id}/input`, { text: 'carry on please' });
      expect(say.status, JSON.stringify(say.body)).toBe(200);
      await until(() => transcript().includes('resumed by the owner'), 150_000).catch((e: Error) => {
        const r = t.db.repos.runs.get(id)!;
        throw new Error(`${e.message}: ${r.status} ${r.reason} ${transcript().slice(-2000)}`);
      });
      expect(transcript()).not.toMatch(/No conversation found/);
      expect(t.db.repos.runs.get(id)!.session_ref).toBe(session);
      await until(() => t.db.repos.runs.get(id)!.status === 'idle', 60_000);
      const rel = await api(t, 'POST', `/runs/${id}/release`, {});
      expect(rel.status, JSON.stringify(rel.body)).toBe(200);
      await until(() => !['idle', 'running', 'starting'].includes(t.db.repos.runs.get(id)!.status), 60_000);
      const ended = t.db.repos.runs.get(id)!;
      expect(`${ended.status}`).toBe('stopped');
      await until(() => {
        try {
          return git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${id}:two.txt`) === 'kept';
        } catch {
          return false;
        }
      }, 60_000).catch((e: Error) => {
        let refs = '';
        try {
          refs = git(tmp, '--git-dir', t.bare, 'for-each-ref');
        } catch {
          /* empty */
        }
        throw new Error(`${e.message}: no vibem/run-${id}:two.txt; refs: ${refs}; run ${JSON.stringify(ended)}`);
      });
      expect(git(tmp, '--git-dir', t.bare, 'show', `vibem/run-${id}:one.txt`)).toBe('one');
    },
  );
});
