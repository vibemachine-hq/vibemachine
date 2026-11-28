// Real Docker check of terminal containers' networks (tasks 490, 491): a workspace terminal and a taken-over run's
// session shell join their project's network, never the default bridge — another project's terminal cannot open a
// connection to them. VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/terminal-network.it.test.ts
// Uses vibemachine-run:dev (must exist locally); every container is memory-capped, managed-labelled and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';
import { RunExecutor, type WorkspaceShell } from '../src/runs.js';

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
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  for (const p of [projA, projB]) {
    try {
      execFileSync('docker', ['network', 'rm', `vibem-proj-${p.toLowerCase()}`], { stdio: 'ignore' });
    } catch {
      // already gone
    }
  }
});

function executor() {
  const ex = new RunExecutor({
    runtime: new DockerRuntime({ defaultLimits: { memoryMb: 128, cpus: 0.5, pids: 64 } }),
    image: 'vibemachine-run:dev',
    adapters: {},
    workspace: {
      prepare: async (input) => {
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
    dataDir: {} as never,
    locks: {} as never,
    masterUrl: 'http://127.0.0.1:3100',
  } as never);
  ex.attach({
    requestSecrets: async () => ({}),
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
});
