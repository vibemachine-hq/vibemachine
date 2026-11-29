// Real Docker check of terminal containers' networks (tasks 490, 491): a workspace terminal and a taken-over run's
// session shell join their project's network, never the default bridge — another project's terminal cannot open a
// connection to them. VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/terminal-network.it.test.ts
// Uses vibemachine-run:dev (must exist locally); every container is memory-capped, managed-labelled and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { RunExecutor, type WorkspaceShell } from '../src/runs.js';
import { TerminalManager } from '../src/terminals.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
// ULIDs (Crockford: no I, L, O, U).
const ulid = (n: string) => `01TN${tag.replace(/[ILOU]/g, 'X')}${n}`.padEnd(26, '0').slice(0, 26);
const projA = ulid('PA');
const projB = ulid('PB');
const dirs: string[] = [];
const shells: WorkspaceShell[] = [];

afterAll(async () => {
  if (!enabled) return;
  for (const s of shells) await s.close().catch(() => undefined);
  // A test that failed before closing its terminal still leaves nothing behind.
  const left = execFileSync(
    'docker',
    ['ps', '-aq', '--filter', `name=vibem-run-${ulid('').slice(0, 10).toLowerCase()}`],
    {
      encoding: 'utf8',
    },
  )
    .split('\n')
    .filter(Boolean);
  if (left.length) execFileSync('docker', ['rm', '-f', ...left], { stdio: 'ignore' });
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  for (const p of [projA, projB]) {
    try {
      execFileSync('docker', ['network', 'rm', `vibem-proj-${p.toLowerCase()}`], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  }
});

function executor(opts: { dataDir?: NodeDataDir; secrets?: Record<string, string> } = {}) {
  const ex = new RunExecutor({
    runtime: new DockerRuntime({ defaultLimits: { memoryMb: 128, cpus: 0.5, pids: 64 } }),
    image: 'vibemachine-run:dev',
    adapters: {},
    workspace: {
      prepare: async (input: { sessionId: string }) => {
        const dir = await mkdtemp(join(tmpdir(), 'vibem-tn-'));
        dirs.push(dir);
        return {
          sessionId: input.sessionId,
          dir,
          metaDir: dir,
          mounts: [{ source: dir, target: dir, readonly: false }],
          user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
          repos: [],
          env: {},
        };
      },
      release: async () => undefined,
    },
    dataDir: (opts.dataDir ?? {}) as never,
    locks: {} as never,
    masterUrl: 'http://127.0.0.1:3100',
  } as never);
  ex.attach({
    requestSecrets: async () => ({ ...opts.secrets }),
    runEvent: async () => undefined,
    closeRun: async () => undefined,
    reportRun: () => undefined,
  });
  return ex;
}

const inspect = (id: string) =>
  JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))[0] as {
    NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
    HostConfig: { Memory: number };
    Config: { Env: string[] };
  };
const sh = (container: string, script: string) =>
  execFileSync('docker', ['exec', container, 'sh', '-c', script], { encoding: 'utf8', timeout: 20_000 }).trim();

describe.skipIf(!enabled)('terminal containers on project networks (tasks 490, 491)', () => {
  it("a workspace terminal of project A is on A's network; B's terminal cannot reach it, A's session shell can", async () => {
    const ex = executor();
    const wsA = await ex.workspaceShell({
      id: ulid('TA'),
      project_id: projA,
      project_slug: 'alpha',
      branch: 'vibem/term-a',
      repos: [],
      memory_mb: 256,
    });
    shells.push(wsA);
    const wsB = await ex.workspaceShell({
      id: ulid('TB'),
      project_id: projB,
      project_slug: 'beta',
      branch: 'vibem/term-b',
      repos: [],
      memory_mb: 256,
    });
    shells.push(wsB);
    const a = inspect(wsA.container);
    expect(Object.keys(a.NetworkSettings.Networks)).toEqual([`vibem-proj-${projA.toLowerCase()}`]);
    expect(Object.keys(inspect(wsB.container).NetworkSettings.Networks)).toEqual([`vibem-proj-${projB.toLowerCase()}`]);
    expect(a.HostConfig.Memory).toBe(256 * 1024 * 1024);
    // Project A serves something in its terminal (like test session 50's `python3 -m http.server`).
    execFileSync('docker', [
      'exec',
      '-d',
      wsA.container,
      'node',
      '-e',
      "require('http').createServer((q, r) => r.end('alpha-secret')).listen(8099)",
    ]);
    const ip = a.NetworkSettings.Networks[`vibem-proj-${projA.toLowerCase()}`]!.IPAddress;
    const probe = `curl -s -m 3 http://${ip}:8099/ || echo unreachable`;
    let fromA = '';
    for (let i = 0; i < 20 && fromA !== 'alpha-secret'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      fromA = sh(wsA.container, `curl -s -m 2 http://127.0.0.1:8099/ || true`);
    }
    expect(fromA).toBe('alpha-secret');
    expect(sh(wsB.container, probe)).toBe('unreachable');

    // A taken-over run of project A (its kept session, as RunExecutor records it at an idle exit) gets a session shell
    // on the same worktree and project network: it reaches A's server.
    const RUN = ulid('RA');
    (ex as unknown as { kept: Map<string, unknown> }).kept.set(RUN, {
      projectId: projA,
      projectSlug: 'alpha',
      provider: 'claude',
      network: { policy: 'full', allow: [] },
      memoryMb: 256,
      dir: wsA.dir,
      user: wsA.user,
      mounts: [{ source: wsA.dir, target: wsA.dir, readonly: false }],
      env: {},
    });
    const session = await ex.sessionShell(RUN, ulid('SA'));
    shells.push(session);
    expect(Object.keys(inspect(session.container).NetworkSettings.Networks)).toEqual([
      `vibem-proj-${projA.toLowerCase()}`,
    ]);
    expect(sh(session.container, probe)).toBe('alpha-secret');
    // The worktree is the run's: a file written in the session shell is in the kept session dir.
    sh(session.container, `echo from-session > ${wsA.dir}/note.txt`);
    expect(sh(wsA.container, `cat ${wsA.dir}/note.txt`)).toBe('from-session');
    await session.close();
    expect(() => inspect(session.container)).toThrow();
  }, 120_000);

  it('a workspace terminal has the run environment (task 494): data-dir tools on PATH, project secrets only in the shell', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibem-tn-data-'));
    dirs.push(root);
    const data = new NodeDataDir(join(root, 'data'), { homes: [join(root, 'home')] });
    await data.init();
    const ex = executor({
      dataDir: data,
      secrets: { PROJECT_API_KEY: `it-secret-${tag}`, VIBEM_GIT_PUSH_TOKEN: 'push' },
    });
    const tm = new TerminalManager({
      engine: new DockerEngine({ timeoutMs: 15_000 }),
      reapEveryMs: 0,
      shells: (spec) => ex.workspaceShell(spec),
    });
    const TERM = ulid('TE');
    await tm.open({
      id: TERM,
      kind: 'workspace',
      run_id: null,
      container: null,
      user: null,
      cols: 80,
      rows: 24,
      idle_minutes: 5,
      workspace: { project_id: projA, project_slug: 'alpha', branch: 'vibem/term-e', repos: [], memory_mb: 256 },
    });
    let out = '';
    const a = tm.attach(TERM, { data: (c) => (out += c.toString()), end: () => undefined });
    a.input(Buffer.from('echo "K=$PROJECT_API_KEY P=${VIBEM_GIT_PUSH_TOKEN:-none}"; echo "PATH=$PATH"\r'));
    const deadline = Date.now() + 15_000;
    while (!/PATH=\S*\/vibem\/tools/.test(out) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(out).toContain(`K=it-secret-${tag} P=none`);
    expect(out).toMatch(/PATH=\S*\/nix\//);
    const container = tm.list()[0]!.container;
    expect(inspect(container).Config.Env.join('\n')).not.toContain(`it-secret-${tag}`);
    a.detach();
    await tm.close(TERM);
  }, 120_000);
  it('an owner root workspace terminal (user 0) has Docker default capabilities: su works; a non-root one has none (task 533)', async () => {
    const ex = executor();
    const tm = new TerminalManager({
      engine: new DockerEngine({ timeoutMs: 15_000 }),
      reapEveryMs: 0,
      shells: (spec) => ex.workspaceShell(spec),
    });
    const open = async (n: string, user: string | null) => {
      const id = ulid(n);
      await tm.open({
        id,
        kind: 'workspace',
        run_id: null,
        container: null,
        user,
        cols: 80,
        rows: 24,
        idle_minutes: 5,
        workspace: {
          project_id: projA,
          project_slug: 'alpha',
          branch: `vibem/term-${n.toLowerCase()}`,
          repos: [],
          memory_mb: 256,
        },
      });
      let out = '';
      const a = tm.attach(id, { data: (c) => (out += c.toString()), end: () => undefined });
      a.input(
        Buffer.from(
          'echo "ID=$(id -u) $(grep CapEff /proc/self/status | tr -d "\\t")"; su -s /bin/sh -c "echo SU-OK" nobody 2>&1; echo DONE-$((40+2))\r',
        ),
      );
      const deadline = Date.now() + 20_000;
      while (!out.includes('DONE-42') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      a.detach();
      await tm.close(id);
      return out;
    };
    const root = await open('RT', '0');
    expect(root).toMatch(/ID=0 CapEff:0*[1-9a-f][0-9a-f]*/);
    expect(root).not.toMatch(/ID=0 CapEff:0{16}\b/);
    expect(root).toMatch(/^SU-OK/m);
    const plain = await open('PT', null);
    expect(plain).toMatch(/ID=\d+ CapEff:0{16}/);
    expect(plain).not.toMatch(/^SU-OK/m);
  }, 120_000);
});
