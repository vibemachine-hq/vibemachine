// Node agent heap soak (task VM-592): one local node takes many runs with big transcripts (many lines, multi-MB tool
// results, commits and a push); after each run ends the heap (after a full GC) must return to a baseline. The steamdeck
// node agent died of a V8 heap OOM after ~11 h with ~245 MB retained. Skipped unless VIBEM_SOAK=1 (it takes minutes);
// VIBEM_SOAK_RUNS (default 12) and VIBEM_SOAK_SNAPSHOT=<dir> (heap snapshots after the warm-up and at the end).
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { setFlagsFromString, writeHeapSnapshot } from 'node:v8';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld, until, type World } from './scenarios/world.js';

const SOAK = process.env.VIBEM_SOAK === '1';
const RUNS = Number(process.env.VIBEM_SOAK_RUNS) || 12;
const MB = 1024 * 1024;
const PROVIDER = (process.env.VIBEM_SOAK_PROVIDER ?? 'claude') as 'claude' | 'codex';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

async function settledHeapMb(): Promise<number> {
  for (let i = 0; i < 4; i++) {
    gc();
    await new Promise((r) => setTimeout(r, 50));
  }
  return process.memoryUsage().heapUsed / MB;
}

/** A dev run with a big transcript: 600 short lines, 4 × 1.5 MB tool results, a commit and the summary. */
const BIG = JSON.stringify({
  name: 'soak',
  turns: [
    {
      steps: [
        ...Array.from({ length: 300 }, (_, i) => ({ text: `progress ${i} ${'x'.repeat(200)}` })),
        { huge: { bytes: 1_500_000 } },
        { shell: 'seq 1 40000' },
        { huge: { bytes: 1_500_000 } },
        ...Array.from({ length: 300 }, (_, i) => ({ shell: `echo line ${i}` })).slice(0, 100),
        { huge: { bytes: 1_500_000 } },
        // A big Write: the tool input travels in the normalised event too (events have no size cut, unlike lines).
        { write: { path: 'big-{{session}}.txt', content: `${'y'.repeat(1_000_000)}\n` } },
        { write: { path: 'src/feature-{{session}}.txt', content: 'implemented\n' } },
        { commit: 'feat: soak' },
        { huge: { bytes: 1_500_000 } },
        { vibem: 'summary "soak run done"' },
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

describe.skipIf(!SOAK)('node agent heap soak (VM-592)', () => {
  it(`${RUNS} runs with big transcripts leave the heap flat`, { timeout: 60 * 60_000 }, async () => {
    const profile = { provider: PROVIDER, model: 'mock', effort: 'low', max_run_minutes: 5 };
    world = await createWorld({
      providers: [PROVIDER],
      config: { modes: { dev: profile, test: profile, merge: profile, design: profile } },
    });
    const w = world;
    // Only the node is measured: the test master keeps transcripts in memory and the test runtime its specs.
    const store = (w.app.transcripts as unknown as { opts: { store: { remove(id: string): void } } }).opts.store;
    const started = (w.runtime as unknown as { started?: unknown[] }).started;
    // A file, not inline: the scenario is too big for the session's environment.
    const scenario = join(mkdtempSync(join(tmpdir(), 'vibem-soak-')), 'soak.json');
    writeFileSync(scenario, BIG);
    w.byMode.dev = scenario;
    const snapDir = process.env.VIBEM_SOAK_SNAPSHOT;
    if (snapDir) mkdirSync(snapDir, { recursive: true });
    const heap: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const run = await w.runOnce({ mode: 'dev' });
      expect(run.status, w.diagnose(run)).toBe('succeeded');
      store.remove(run.id);
      if (started) started.length = 0;
      // The transcript reached the master and was acknowledged: the node's spool drops it.
      await new Promise((r) => setTimeout(r, 1500));
      heap.push(await settledHeapMb());
      console.log(`soak run ${i + 1}/${RUNS}: heap ${heap.at(-1)!.toFixed(1)} MB`);
      if (snapDir && (i === 2 || i === RUNS - 1)) writeHeapSnapshot(join(snapDir, `soak-${i + 1}.heapsnapshot`));
    }
    // Baseline after the warm-up (caches, JIT, lazily built modules); the rest must stay within a few MB of it.
    const base = heap[2]!;
    const growth = heap.at(-1)! - base;
    console.log(`soak heap: ${heap.map((h) => h.toFixed(1)).join(' ')} (growth after warm-up ${growth.toFixed(1)} MB)`);
    expect(growth).toBeLessThan(Math.max(8, (RUNS - 3) * 0.5));
  });
});

// Master + node soak (task VM-688): the same big runs against a master that keeps its transcripts on disk like prod
// (nothing is dropped by the test), the node's channel cut mid-run every run (reconnect + spool replay), and the run's
// transcript, the run list and the node read through the API like the UI does. The whole process heap (master and
// node agent share it here) must return to the baseline after a forced GC.
describe.skipIf(!SOAK)('master + node heap soak (VM-688)', () => {
  it(`${RUNS} runs with reconnects leave the master and node heap flat`, { timeout: 60 * 60_000 }, async () => {
    const profile = { provider: PROVIDER, model: 'mock', effort: 'low', max_run_minutes: 5 };
    world = await createWorld({
      providers: [PROVIDER],
      fileTranscripts: true,
      config: { modes: { dev: profile, test: profile, merge: profile, design: profile } },
    });
    const w = world;
    const started = (w.runtime as unknown as { started?: unknown[] }).started;
    const scenario = join(mkdtempSync(join(tmpdir(), 'vibem-soak-')), 'soak.json');
    writeFileSync(scenario, BIG);
    w.byMode.dev = scenario;
    // Cut the node's channel 1.5 s into each session: the agent reconnects and replays what the master did not ack.
    const agent = w.node.agent as unknown as { ws?: { close(): void }; state: string };
    let reconnects = 0;
    w.onSessionStart = () => {
      setTimeout(() => {
        agent.ws?.close();
        reconnects++;
      }, 1500);
    };
    const snapDir = process.env.VIBEM_SOAK_SNAPSHOT;
    if (snapDir) mkdirSync(snapDir, { recursive: true });
    const heap: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const run = await w.runOnce({ mode: 'dev' });
      expect(run.status, w.diagnose(run)).toBe('succeeded');
      if (started) started.length = 0;
      await until(() => agent.state === 'connected', 10_000, 'node reconnected');
      // The UI: the run's transcript (all pages), the runs list and the node.
      for (const format of ['normalized', 'raw']) {
        for (let after = 0; ;) {
          const path = `/runs/${run.id}/transcript?format=${format}&after_seq=${after}&limit=500`;
          const page = await w.api<{ items: { seq: number }[] }>('GET', path);
          expect(page.status).toBe(200);
          if (!page.body.items.length) break;
          after = page.body.items.at(-1)!.seq;
        }
      }
      expect((await w.api('GET', '/runs?project=demo')).status).toBe(200);
      expect((await w.api('GET', `/nodes/${w.node.node.id}`)).status).toBe(200);
      await new Promise((r) => setTimeout(r, 1500));
      heap.push(await settledHeapMb());
      console.log(`master+node soak run ${i + 1}/${RUNS}: heap ${heap.at(-1)!.toFixed(1)} MB`);
      if (snapDir && (i === 2 || i === RUNS - 1)) writeHeapSnapshot(join(snapDir, `master-soak-${i + 1}.heapsnapshot`));
    }
    expect(reconnects).toBeGreaterThanOrEqual(RUNS);
    const base = heap[2]!;
    const growth = heap.at(-1)! - base;
    console.log(
      `master+node soak heap: ${heap.map((h) => h.toFixed(1)).join(' ')} (growth after warm-up ${growth.toFixed(1)} MB)`,
    );
    expect(growth).toBeLessThan(Math.max(8, (RUNS - 3) * 0.5));
  });
});
