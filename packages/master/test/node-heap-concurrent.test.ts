// Node heap with concurrent runs and clones (task VM-1917): the steamdeck node died of a heap OOM while 5 runs were
// active and two more cloned the workspace (a 57.7 MiB pack) through the master's git proxy. Here one process holds
// the master and the node (the measurement is the sum of both): 5 runs with big transcripts are active while 3 git
// clients clone a ~60 MiB repo through the master's read proxy with a run's read token. The heap in use, sampled every
// 50 ms, must stay under 60 % of the steamdeck node's heap limit (780 MB). Skipped unless VIBEM_SOAK=1 (a few minutes).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, PerformanceObserver } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './scenarios/world.js';

const SOAK = process.env.VIBEM_SOAK === '1';
const MB = 1024 * 1024;
/** The steamdeck node's heap limit (1 GB container, VM-592) and the share the acceptance allows. */
const NODE_HEAP_LIMIT_MB = 780;
const MAX_SHARE = 0.6;
const run = promisify(execFile);
/** Clients cloning at once (`VIBEM_SOAK_CLONES`, default 3; 0 = the same runs without the big repo, a baseline). */
const CLONES = Number(process.env.VIBEM_SOAK_CLONES ?? 3);

/** A dev run with a big transcript: 300 lines, 4 × 1.5 MB tool results, a 1 MB Write and a commit. */
const BIG = JSON.stringify({
  name: 'soak',
  turns: [
    {
      steps: [
        ...Array.from({ length: 300 }, (_, i) => ({ text: `progress ${i} ${'x'.repeat(200)}` })),
        { huge: { bytes: 1_500_000 } },
        { shell: 'seq 1 40000' },
        { huge: { bytes: 1_500_000 } },
        { huge: { bytes: 1_500_000 } },
        { write: { path: 'big-{{session}}.txt', content: `${'y'.repeat(1_000_000)}\n` } },
        { write: { path: 'src/feature-{{session}}.txt', content: 'implemented\n' } },
        { commit: 'feat: soak' },
        { huge: { bytes: 1_500_000 } },
        { text: 'Done.' },
      ],
      usage: { input: 1000, output: 200, cost_usd: 0.05 },
    },
  ],
});

let world: World | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

describe.skipIf(!SOAK)('node heap with 5 active runs and 3 clones (VM-1917)', () => {
  it('stays under 60 % of the node heap limit', { timeout: 30 * 60_000 }, async () => {
    const profile = { provider: 'claude', model: 'mock', effort: 'low', max_run_minutes: 5 };
    world = await createWorld({
      providers: ['claude'],
      config: { modes: { dev: profile, test: profile, merge: profile, design: profile } },
    });
    const w = world;
    // A repo whose pack is ~60 MiB (incompressible content), like the workspace of the incident.
    if (CLONES > 0) {
      // Not kept: the strings would count as heap of the test itself.
      const files: Record<string, string> = {};
      for (let i = 0; i < 6; i++) files[`blob-${i}.bin`] = randomBytes(10 * MB).toString('latin1');
      w.pushRemote('main', files, 'big content');
    }
    const scenario = join(mkdtempSync(join(tmpdir(), 'vibem-soak-')), 'soak.json');
    writeFileSync(scenario, BIG);
    w.byMode.dev = scenario;
    // A session's read token (its env), for the clones through the proxy.
    let token: string | undefined;
    w.onSessionStart = (spec) => {
      token ??= spec.secretEnv?.VIBEM_GIT_READ_TOKEN ?? spec.env.VIBEM_GIT_READ_TOKEN;
    };
    let peak = 0;
    let peakLive = 0;
    const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 50);
    // The live heap: in use right after each major GC (what a heap OOM is about; garbage is not counted).
    const gcs = new PerformanceObserver((list) => {
      const major = list
        .getEntries()
        .some((e) => (e as { detail?: { kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR);
      if (major) peakLive = Math.max(peakLive, process.memoryUsage().heapUsed);
    });
    gcs.observe({ entryTypes: ['gc'] });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await w.api<{ id: string }>('POST', '/projects/demo/runs', { mode: 'dev' });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        ids.push(res.body.id);
      }
      const end = Date.now() + 300_000;
      while (!token && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
      expect(token, 'a session got a read token').toBeTruthy();
      if (CLONES > 0) {
        const url = new URL(w.url);
        url.username = 'vibem-run';
        url.password = token!;
        url.pathname = '/git-proxy/demo/demo.git';
        const dir = mkdtempSync(join(tmpdir(), 'vibem-clones-'));
        const t0 = Date.now();
        await Promise.all(
          Array.from({ length: CLONES }, (_, i) => i + 1).map((n) =>
            run('git', ['clone', '--quiet', '--no-checkout', url.toString(), join(dir, `c${n}`)], {
              env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
              maxBuffer: 1 << 20,
            }),
          ),
        );
        const { stdout } = await run('git', ['-C', join(dir, 'c1'), 'count-objects', '-vH']);
        console.log(`${CLONES} clones in ${Date.now() - t0} ms: ${stdout.replace(/\n/g, ' ')}`);
      }
      const runs = await Promise.all(ids.map((id) => w.waitEnded(id, 600_000)));
      expect(runs.map((r) => r.status)).toEqual(Array(5).fill('succeeded'));
    } finally {
      clearInterval(sample);
      gcs.disconnect();
    }
    const peakMb = peak / MB;
    const liveMb = peakLive / MB;
    console.log(
      `${CLONES} clones: peak heap (master + node + test git server) in use ${peakMb.toFixed(0)} MB, live after a major GC ${liveMb.toFixed(0)} MB; ` +
        `60 % of the node's limit: ${NODE_HEAP_LIMIT_MB * MAX_SHARE} MB`,
    );
    expect(liveMb).toBeLessThan(NODE_HEAP_LIMIT_MB * MAX_SHARE);
  });
});
