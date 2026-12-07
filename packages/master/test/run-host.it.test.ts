// M7 host runtime acceptance (task 140): a dev run through a real master and a joined `vibem-node`, executed in a
// systemd transient unit on this host instead of a container.
//   VIBEM_IT_HOST=1 pnpm vitest run packages/master/test/run-host.it.test.ts   (needs `sudo -n` or root, systemd)
// A separately joined `vibem-node` (the master's in-process node does not advertise runtimes, task 472); not root, so
// VIBEM_HOST_RUNTIME=sudo (development mode: the unit runs as the node's own user).
// The mock `codex` (tool version `mock` in the node data dir) edits a file and commits; the node pushes
// `vibem/run-<id>`; the run record says runtime host; no vibem-run-* unit is left behind.
// Regression for task 466: the secrets env file used to be deleted before systemd started the unit, so about half of
// the runs failed ('exit code 1', journal: 'Failed to load environment files').
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { mkdir, mkdtemp, symlink } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeDataDir, nodeMain, type NodeAgent } from '@vibem/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';
import { freeTestPort, listenOnTestPort } from './ports.js';
import { startHttpGit } from '../../node/test/http-git.js';

const enabled = process.env.VIBEM_IT_HOST === '1';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
let tmp: string;
/** A local non-loopback IPv4 for the TLS variant, Docker's bridge first (like test tls.e2e, task 260). */
const tlsAddress = (() => {
  const all = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, address: a.address })),
  );
  return (all.find((a) => a.name === 'docker0') ?? all[0])?.address;
})();
/** The units' mount root (/vibem) is created on the host; removed again when it was not there before. */
const hadVibemRoot = existsSync('/vibem');
const cleanups: (() => Promise<void> | void)[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
const root = (...argv: string[]) => spawnSync(isRoot ? argv[0]! : 'sudo', isRoot ? argv.slice(1) : ['-n', ...argv]);
const runUnits = (id: string) =>
  execFileSync('systemctl', ['list-units', '--all', '--plain', '--no-legend', `vibem-run-*${id.toLowerCase()}*`], {
    encoding: 'utf8',
  }).trim();

async function until(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 250));
  }
}

beforeAll(async () => {
  if (!enabled) return;
  tmp = await mkdtemp(join(tmpdir(), 'vibem-run-host-it-'));
  chmodSync(tmp, 0o755);
});
afterAll(async () => {
  if (!enabled) return;
  for (const c of cleanups.splice(0).reverse()) await c();
  root('rm', '-rf', tmp);
  if (!hadVibemRoot) root('rmdir', '/vibem');
});

describe.skipIf(!enabled)('a dev run in a host unit with the mock Codex CLI (task 140)', () => {
  // `tls`: the master on a non-loopback address with its internal TLS (task 260); the node joins over https with the
  // pinned CA, and the run's secrets (the repo credential) reach it without VIBEM_NODE_SECRETS_INSECURE.
  it.each(['loopback', ...(tlsAddress ? ['tls'] : [])])(
    'over %s: runs on runtime host, commits, pushes vibem/run-<id>, leaves no unit',
    { timeout: 240_000 },
    async (variant) => {
      const viaTls = variant === 'tls';
      const bare = join(tmp, `demo-${variant}.git`);
      git(tmp, 'init', '--quiet', '--bare', '-b', 'main', bare);
      const seed = join(tmp, `seed-${variant}`);
      git(tmp, 'init', '--quiet', '-b', 'main', seed);
      execFileSync('sh', ['-c', 'echo "# Demo" > "$1/README.md"', 'sh', seed]);
      git(seed, 'add', '-A');
      git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
      git(seed, 'push', '--quiet', bare, 'main');

      // The node's data dir with the mock codex as tool version `mock` (SPEC §17.31).
      const nodeDir = join(tmp, `node-${variant}`);
      const dataDir = new NodeDataDir(join(nodeDir, 'data'));
      await dataDir.init();
      const kit = join(import.meta.dirname, '..', '..', 'agent-adapters', 'testkit', 'install.mjs');
      const toolDir = join(dataDir.path('tools'), 'codex', 'mock');
      await mkdir(toolDir, { recursive: true });
      execFileSync('node', [kit, toolDir, 'codex', '--scenario', 'dev-session']);
      await symlink('mock', join(dataDir.path('tools'), 'codex', 'current'));
      // The remote over smart HTTP (a real node only clones http/https remotes), with a vault credential.
      const gitSrv = await startHttpGit(tmp, await freeTestPort(3111), { username: 'it', password: 'pw-host-it' });
      cleanups.push(() => gitSrv.close());

      const db = memoryDb();
      const tokens = new TokenService({ repos: db.repos });
      const host = viaTls ? tlsAddress! : '127.0.0.1';
      const app = await buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master' }),
        logger: createLogger({ level: (process.env.IT_LOG ?? 'silent') as 'silent', redactor: new Redactor() }),
        db,
        tokens,
        ...(viaTls
          ? { nodeTls: new NodeTls({ dir: join(nodeDir, 'tls'), local: () => ({ dns: ['localhost'], ips: [host] }) }) }
          : {}),
      });
      const port = await listenOnTestPort((p) => app.listen({ port: p, host }));
      cleanups.push(async () => {
        await app.close();
        db.close();
      });
      const url = `http://${host}:${port}`;
      const owner = tokens.create({ scope: 'owner' }).secret;
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${url}/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: res.status, body: (await res.json()) as Record<string, unknown> };
      };

      // A real `vibem-node` (join + run) offering the host runtime: as a non-root node via `sudo -n`.
      const token = (await call('POST', '/nodes/tokens', {})).body as { secret: string; ca_fingerprint?: string };
      const jt = token.secret;
      const log: string[] = [];
      const env = {
        VIBEM_NODE_CONFIG: join(nodeDir, 'node.json'),
        VIBEM_JOIN_TOKEN: jt,
        VIBEM_NODE_DATA: join(nodeDir, 'data'),
        VIBEM_NODE_SPOOL_DIR: join(nodeDir, 'spool'),
        VIBEM_NODE_REAP_ORPHANS: '0',
        VIBEM_HOST_RUNTIME: isRoot ? 'on' : 'sudo',
        ...(isRoot ? { VIBEM_HOST_RUN_USER: 'root' } : {}),
      };
      const io = { env, out: (l: string) => log.push(l), err: (l: string) => log.push(l) };
      const joinArgs = viaTls
        ? ['--master', `https://${host}:${port}`, '--ca-sha256', token.ca_fingerprint!]
        : ['--master', url];
      expect(await nodeMain(['join', ...joinArgs, '--name', 'pi-host'], io), log.join('\n')).toBe(0);
      let stop!: () => void;
      const stopSignal = new Promise<void>((r) => (stop = r));
      let agent: NodeAgent | undefined;
      const running = nodeMain(['run'], {
        ...io,
        stopSignal,
        onAgent: (a) => (agent = a),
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
        diskUsage: () =>
          Promise.resolve({
            measured_at: new Date().toISOString(),
            images_mb: 0,
            caches_mb: 0,
            workspaces_mb: 0,
            total_mb: 0,
            runs: {},
          }),
        runStats: () => Promise.resolve({}),
      });
      cleanups.push(async () => {
        stop();
        await running;
      });
      await until(() => agent?.state === 'connected', 15_000);
      const node = db.repos.nodes.list().find((n) => n.name === 'pi-host')!;
      // The real node agent reports the host's 1-minute load: a busy host must not refuse the run as overloaded
      // (VM-1042 admission; VM-1070).
      db.repos.nodes.update(node.id, { settings: { ...node.settings, max_load_per_core: 0 } } as never);
      // Over TLS from a non-loopback peer the channel counts as secure; over loopback it is secure anyway.
      expect(app.nodes!.channelSecure(node.id)).toBe(true);
      // The heartbeat advertises the host runtime.
      await until(() => (db.repos.nodes.get(node.id)?.last_heartbeat?.runtimes ?? []).includes('host'), 30_000).catch(
        (e: Error) => {
          throw new Error(
            `${e.message}: ${JSON.stringify(db.repos.nodes.get(node.id)?.last_heartbeat)} ${log.join(' | ')}`,
          );
        },
      );

      const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
      db.repos.projects.update(project.id, {
        config_overrides: {
          modes: { dev: { provider: 'codex', model: 'mock', effort: 'low', max_run_minutes: 5 } },
          resources: { mem_limit_mb: 512, cpus: 1, pids: 256 },
          runtime: { dev: 'host' },
        },
      } as never);
      db.repos.repos.create({
        project_id: project.id,
        name: 'workspace',
        role: 'workspace',
        remote: `${gitSrv.url}/demo-${variant}.git`,
        credential: 'DEMO_REPO_CRED',
      } as never);
      expect((await call('POST', '/secrets', { name: 'DEMO_REPO_CRED', value: 'it:pw-host-it' })).status).toBe(201);
      const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-mock', kind: 'subscription' });
      db.repos.accounts.update(acc.id, { nodes: [node.id] });

      const res = await fetch(`${url}/api/v1/projects/demo/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'dev' }),
      });
      const body = (await res.json()) as { id: string };
      expect(res.status, JSON.stringify(body)).toBe(201);
      const { id } = body;
      await until(() => {
        return !['queued', 'starting', 'running'].includes(db.repos.runs.get(id)!.status);
      }, 200_000);

      const run = db.repos.runs.get(id)!;
      expect(run.reason, JSON.stringify(run)).toBe('agent finished');
      expect(run.status).toBe('succeeded');
      expect(run.runtime).toBe('host');
      // It really ran as a systemd unit: the journal has the unit's lifecycle.
      const unit = `vibem-run-${id.toLowerCase()}`;
      const journal = execFileSync('journalctl', ['-q', '--no-pager', '-o', 'cat', '-u', unit], { encoding: 'utf8' });
      expect(journal, unit).toMatch(/Started|Deactivated|Finished/);
      const branch = `vibem/run-${id}`;
      expect(run.branches).toEqual({ workspace: branch });
      expect(run.commits).toEqual([
        { repo: 'workspace', sha: expect.stringMatching(/^[0-9a-f]{40}$/), message: 'feat: add greeting' },
      ]);
      // The agent's commit reached the remote (on the run branch, or already merged into main by the node-side merge
      // of a generic remote, which removes the branch — timing decides which one the test sees).
      const sha = run.commits[0]!.sha;
      expect(git(tmp, '--git-dir', bare, 'show', `${sha}:src/hello.txt`)).toBe('hello VibeMachine');
      const refs = git(tmp, '--git-dir', bare, 'for-each-ref', '--contains', sha, '--format=%(refname)');
      expect(refs).toMatch(new RegExp(`refs/heads/(main|${branch})`));
      const kinds = app.transcripts!.read(id).items.flatMap((i) => ('events' in i ? i.events.map((e) => e.kind) : []));
      expect(kinds).toEqual(expect.arrayContaining(['session', 'tool', 'text', 'usage', 'result']));
      expect(run.usage.output).toBe(340);
      // No unit of this run is left (active or failed).
      expect(runUnits(id)).toBe('');
    },
  );

  it('refuses host for a restricted network policy with a clear reason', { timeout: 30_000 }, async () => {
    // Uses only the master's admission check: no node needed.
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
    });
    try {
      const p = db.repos.projects.create({ slug: 'locked', name: 'Locked' });
      db.repos.projects.update(p.id, {
        config_overrides: { runtime: { dev: 'host' }, network: { dev: { policy: 'none' } } },
      } as never);
      db.repos.repos.create({ project_id: p.id, name: 'workspace', role: 'workspace', remote: tmp } as never);
      const owner = tokens.create({ scope: 'owner' }).secret;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/locked/runs',
        headers: { authorization: `Bearer ${owner}` },
        payload: { mode: 'dev' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { details: { reason: 'runtime_network', policy: 'none' } } });
    } finally {
      await app.close();
      db.close();
    }
  });
});
