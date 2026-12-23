// The built-in node of a `master+node` master measures and does what `vibem-node run` does (task VM-2453): both build
// their agent from `nodeCore`. It sheds load (VM-1048), reports the runs' peak memory (VM-441), GPU use (VM-191) and
// pending OS updates (VM-37), and its heartbeat has the keys of a joined node's.
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { loadEnv } from '../env.js';
import { createLogger } from '../logger.js';
import { startLocalNode } from './local.js';
import { Redactor } from '../redact.js';
import { memoryDb } from '../../test/db.js';
import { neutralProbe } from '../../test/neutral-probe.js';
import { listenOnTestPort } from '../../test/ports.js';
import { NodeDataDir, nodeMain, realProbe, type RunExecutor } from '@vibem/node';
import type { NodeHeartbeat } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.useRealTimers();
});

async function until(what: string, cond: () => boolean, tries = 600): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i > tries) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Each test starts a real master and its node: a few seconds, over 10 s on a machine with a load of 4 per core.
vi.setConfig({ testTimeout: 30_000 });

const CORES = 4;

/** A real master with its built-in node and one running run of 4 CPUs; the machine's load is set by the test. */
async function world(overrides: Partial<Parameters<typeof startLocalNode>[0]> = {}) {
  // Intervals and the clock are the test's (they follow real time until it jumps); sockets and timeouts are real.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true });
  const tmp = await mkdtemp(join(tmpdir(), 'nrem-local-'));
  const dataDir = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await dataDir.init();
  await mkdir(join(dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
  await writeFile(join(dataDir.path('accounts'), 'codex-pi', 'codex', 'auth.json'), '{}');
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
  cleanups.push(async () => {
    await app.close();
    db.close();
    await rm(tmp, { recursive: true, force: true });
  });
  const runtime = new FakeRuntime();
  runtime.script({ output: [], hang: true } as never);
  const machine = { load: 1 };
  const limits: number[] = [];
  const nothing = { images_mb: 0, caches_mb: 0, workspaces_mb: 0, total_mb: 0, runs: {} };
  const local = startLocalNode({
    probe: {
      ...neutralProbe,
      loadavg: () => [machine.load, machine.load, machine.load],
      cpuTimes: () => Array.from({ length: CORES }, () => ({ user: 1, nice: 0, sys: 0, idle: 1, irq: 0 })),
    },
    nodes: app.nodes!,
    url: `http://127.0.0.1:${port}`,
    name: 'pi',
    dataDir,
    env: {},
    spoolDir: join(tmp, 'spool'),
    runtime,
    runControl: {
      update: (_run: string, l: { cpus?: number }) => (limits.push(l.cpus!), Promise.resolve()),
    } as never,
    workspace: {
      prepare: (input: { sessionId: string }) =>
        Promise.resolve({
          sessionId: input.sessionId,
          dir: `/work/${input.sessionId}`,
          metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
          mounts: [],
          user: '1000:1000',
          repos: [],
          env: {},
        }),
    } as never,
    diskUsage: () => Promise.resolve({ measured_at: new Date().toISOString(), ...nothing }),
    runStats: () => Promise.resolve({}),
    devices: () => Promise.resolve([]),
    inventory: () => Promise.reject(new Error('no docker in this test')),
    imageInfo: () => Promise.reject(new Error('no docker in this test')),
    toolRegistry: { latest: () => Promise.resolve('0.172.0') } as never,
    toolInstaller: {
      async install(pkg: string, version: string, dir: string, o?: { bin?: string }) {
        await mkdir(join(dir, 'bin'), { recursive: true });
        await writeFile(join(dir, 'bin', o?.bin ?? pkg.split('/').pop()!), '#!/bin/sh\n');
        await writeFile(join(dir, 'bin', 'VERSION'), `codex-cli ${version}`);
      },
      smoke: (dir: string) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
    } as never,
    initialBackoffMs: 20,
    ...overrides,
  });
  cleanups.push(() => {
    // stop() waits up to 5 s for a run that never ends.
    if (runtime.started.length) runtime.exit(0);
    return local.stop();
  });
  await until('heartbeat', () => !!db.repos.nodes.get(local.node.id)?.last_heartbeat);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  db.repos.projects.update(project.id, {
    config_overrides: {
      modes: { dev: { model: 'gpt-6-luna', effort: 'low' } },
      resources: { limits: { cpus: CORES } },
    },
  } as never);
  const acc = db.repos.accounts.create({ provider: 'codex', name: 'codex-pi', kind: 'subscription' });
  db.repos.accounts.update(acc.id, { nodes: [local.node.id] });
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/projects/demo/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dev' }),
  });
  const run = (await res.json()) as { id: string };
  expect(res.status, JSON.stringify(run)).toBe(201);
  await until('running', () => db.repos.runs.get(run.id)?.status === 'running');
  const executor = (local.agent as unknown as { opts: { runs: RunExecutor } }).opts.runs;
  await until('the session', () => executor.sheddable().length === 1);
  return { tmp, db, port, owner, local, runtime, machine, limits, executor, run };
}

/** `min` minutes with a load of 25 per core. */
async function overload(machine: { load: number }, min: number): Promise<void> {
  machine.load = 25 * CORES;
  for (let i = 0; i < min * 6; i++) await vi.advanceTimersByTimeAsync(10_000);
}

it('lowers the CPU limit of its newest run after 2 min of overload, not after stop()', async () => {
  const w = await world();
  const cpus = w.executor.sheddable()[0]!.cpus;
  await overload(w.machine, 1);
  expect(w.limits).toEqual([]);
  await overload(w.machine, 2);
  expect(w.limits).toEqual([cpus / 2]);

  // A stopped node looks at the load no more (restoring the limits: shedding.test.ts).
  const sheddable = vi.spyOn(w.executor, 'sheddable');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sheddable).toHaveBeenCalled();
  w.runtime.exit(0);
  await w.local.stop();
  sheddable.mockClear();
  await overload(w.machine, 1);
  expect(sheddable).not.toHaveBeenCalled();
});

it('reports the peak memory its run stats measured when the run ends', async () => {
  const measured: { run?: string } = {};
  const w = await world({
    runStats: (peaks) => {
      if (measured.run) peaks.observe(measured.run, 700);
      return Promise.resolve(measured.run ? { [measured.run]: { cpu_pct: 1, memory_mb: 300 } } : {});
    },
  });
  measured.run = w.run.id;
  const measuredAt = () => w.db.repos.nodes.get(w.local.node.id)?.last_heartbeat?.run_stats?.[w.run.id];
  for (let i = 0; i < 12 && !measuredAt(); i++) await vi.advanceTimersByTimeAsync(10_000);
  await until('a heartbeat with the measurement', () => !!measuredAt());
  w.runtime.exit(0);
  await until('the end', () => !!w.db.repos.runs.get(w.run.id)?.ended_at);
  expect(w.db.repos.runs.get(w.run.id)?.resources_used?.peak_memory_mb).toBe(700);
});

it('its heartbeat has the keys of a joined node: GPU use, OS updates and the rest', async () => {
  const at = new Date().toISOString();
  const facts = {
    diskUsage: () =>
      Promise.resolve({ measured_at: at, images_mb: 0, caches_mb: 0, workspaces_mb: 0, total_mb: 0, runs: {} }),
    runStats: () => Promise.resolve({}),
    devices: () => Promise.resolve([]),
    gpuUsage: () =>
      Promise.resolve({
        gpus: [
          {
            pci: '0000:01:00.0',
            vendor: 'nvidia' as const,
            index: 0,
            utilization_pct: 5,
            vram_used_mb: 100,
            vram_total_mb: 8192,
          },
        ],
        runs: {},
      }),
    osUpdates: () => ({
      checked_at: at,
      manager: 'apt' as const,
      source: 'host' as const,
      count: 2,
      security: 1,
      packages: [],
      reboot_required: true,
    }),
  };
  // Memory pressure is the machine's: hidden by the neutral probe, read by the joined node.
  const w = await world({
    ...facts,
    probe: { ...neutralProbe, memoryPressure: () => realProbe.memoryPressure?.() },
  });

  const url = `http://127.0.0.1:${w.port}`;
  const token = await fetch(`${url}/api/v1/nodes/tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${w.owner}`, 'content-type': 'application/json' },
    body: '{}',
  }).then(async (r) => ((await r.json()) as { secret: string }).secret);
  await mkdir(join(w.tmp, 'binfmt'));
  const env = {
    VIBEM_NODE_CONFIG: join(w.tmp, 'joined', 'node.json'),
    VIBEM_JOIN_TOKEN: token,
    VIBEM_NODE_DATA: join(w.tmp, 'joined', 'data'),
    VIBEM_NODE_SPOOL_DIR: join(w.tmp, 'joined', 'spool'),
    VIBEM_NODE_REAP_ORPHANS: '0',
    VIBEM_BINFMT_DIR: join(w.tmp, 'binfmt'),
  };
  const log: string[] = [];
  const io = { env, out: () => undefined, err: (l: string) => void log.push(l) };
  expect(await nodeMain(['join', '--master', url, '--name', 'joined'], io), log.join('\n')).toBe(0);
  let stop!: () => void;
  const running = nodeMain(['run'], {
    ...io,
    ...facts,
    stopSignal: new Promise<void>((r) => (stop = r)),
    inventory: () => Promise.reject(new Error('no docker in this test')),
    dockerPing: () => Promise.resolve(),
  });
  cleanups.push(async () => {
    stop();
    await running;
  });

  const beat = (name: string) => w.db.repos.nodes.list().find((n) => n.name === name)?.last_heartbeat;
  const full = (hb: NodeHeartbeat | null | undefined) =>
    !!(hb?.system?.updates && hb.gpu_usage && hb.run_stats && hb.disk_usage);
  for (let i = 0; i < 60 && !(full(beat('pi')) && full(beat('joined'))); i++) {
    await vi.advanceTimersByTimeAsync(5_000);
    await new Promise((r) => setTimeout(r, 50));
  }
  const local = beat('pi')!;
  const joined = beat('joined')!;
  expect(local.system?.updates).toMatchObject({ security: 1, reboot_required: true });
  expect(local.gpu_usage).toHaveLength(1);
  // What only shows while something is there: logins with a plan, a slow collection.
  const keys = (o: object) =>
    Object.keys(o)
      .filter((k) => k !== 'account_plans' && k !== 'slow_collect_s')
      .sort();
  expect(keys(local)).toEqual(keys(joined));
  expect(keys(local.system!)).toEqual(keys(joined.system!));
  // Fresh numbers of a slow heartbeat (VM-1043).
  expect((w.local.agent as unknown as { opts: { quickHeartbeat?: unknown } }).opts.quickHeartbeat).toBeTypeOf(
    'function',
  );
});
