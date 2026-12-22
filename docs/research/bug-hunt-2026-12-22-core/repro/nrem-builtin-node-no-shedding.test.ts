// VM-2222: the built-in node of a `master+node` master (the default of docker-compose.yml) never sheds load. The load
// shedder of VM-1048 is started by `vibem-node run` only (packages/node/src/main.ts); `startLocalNode` (the master's
// packages/master/src/nodes/local.ts, "Same capabilities as `vibem-node run`") has none, nor the fresh numbers of an
// overloaded node (VM-1043), the GPU use (VM-191) and the runs' peak memory (VM-441).
// Expected (SPEC, load shedding): above cores × max_load_per_core for 2 min "it halves the CPU limit of its newest
// running Docker run"; the SPEC names no exception for the built-in node.
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { startLocalNode } from '../../../../packages/master/src/nodes/local.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { neutralProbe } from '../../../../packages/master/test/neutral-probe.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import { LoadShedder, SHED_INTERVAL_MS, type ShedTarget } from '../../../../packages/node/src/shedding.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';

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

const CORES = 4;

/** A real master with its built-in node and one running run of 4 CPUs; the machine's load is set by the test. */
async function world() {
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
      prepare: (input) =>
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
  });
  cleanups.push(() => local.stop());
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
  const executor = (local.agent as unknown as { opts: { runs: ShedTarget } }).opts.runs;
  await until('the session', () => executor.sheddable().length === 1);
  return { machine, limits, executor, run };
}

/** Four minutes with a load of 25 per core. */
async function overload(machine: { load: number }): Promise<void> {
  machine.load = 25 * CORES;
  for (let i = 0; i < 24; i++) await vi.advanceTimersByTimeAsync(10_000);
}

it('control: with the shedder of `vibem-node run` on the same executor, the run is throttled', async () => {
  const w = await world();
  const cpus = w.executor.sheddable()[0]!.cpus;
  const shedder = new LoadShedder({ target: w.executor, sample: () => ({ load: w.machine.load, cores: CORES }) });
  const timer = setInterval(() => void shedder.tick(), SHED_INTERVAL_MS);
  await overload(w.machine);
  clearInterval(timer);
  expect(w.limits).toEqual([cpus / 2]);
});

it('the built-in node lowers the CPU limit of its newest run after 2 min of overload', async () => {
  const w = await world();
  const cpus = w.executor.sheddable()[0]!.cpus;
  await overload(w.machine);
  expect(w.limits).toEqual([cpus / 2]);
});
