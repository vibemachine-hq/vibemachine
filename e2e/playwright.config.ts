/**
 * UI e2e suite (task 73, ROADMAP M4 acceptance): every M4 screen at 1280 px and 390 px against a throwaway master
 * seeded with demo data (`scripts/seed-ui.mjs`: long Cyrillic names, every inbox kind, live and ended runs).
 * Run: `pnpm e2e` (needs `pnpm build`). Screenshots go to `$VIBEM_E2E_SHOTS` (default
 * /var/tmp/VibeMachine-shots/e2e), never into git. Headless Chromium.
 * Parallel (task VM-530): `VIBEM_TEST_WORKERS` workers (default the run's CPUs, at most 3 on a small host; see
 * scripts/test-workers.mjs), capped by the free test ports; each worker has its own seeded master (`e2e/fixtures.ts`).
 * Tests run once; a failed test is retried once in a fresh worker (fresh master): passed then = flaky (reported),
 * failed again = failure.
 * Load (task VM-560): with more busy processes than CPUs every step is slower, so the test and expect timeouts are
 * multiplied by `VIBEM_E2E_LOAD` (default `e2eLoad(workers, CPUs)` from scripts/test-workers.mjs: 1 alone, 3 with 8
 * workers on 8 CPUs); `test.setTimeout()` in specs is scaled too (e2e/fixtures.ts).
 * `VIBEM_E2E_SCHEME=dark` runs everything in the dark theme (design audits, task 372; pair it with another
 * `VIBEM_E2E_SHOTS` directory).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, defineConfig } from '@playwright/test';
import { e2eLoad, testCpus, testWorkers } from '../scripts/test-workers.mjs';

/** Test ports reserved for specs that start their own servers beside the worker masters (setup-git: master + Gitea). */
export const RESERVED_PORTS = 2;

/** Free test ports (3101–3119) right now; checked in a child process because the config is synchronous. */
function freeTestPorts(): number {
  const probe = `const net=require('node:net');let n=0;const ports=[];for(let p=3101;p<=3119;p++)ports.push(p);
(async()=>{for(const p of ports){await new Promise(r=>{const s=net.createServer();s.once('error',()=>r());
s.listen({port:p,host:'127.0.0.1',exclusive:true},()=>{n++;s.close(()=>r());});});}console.log(n);})();`;
  const r = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8' });
  return Number(r.stdout.trim()) || 0;
}

/**
 * Workers of this run: `VIBEM_TEST_WORKERS` (default the CPUs), never more than the free test ports allow — one master
 * per worker plus RESERVED_PORTS. No free port at all fails at once. Computed in the main process only (a worker loads
 * the config too, while the masters already hold their ports).
 */
function e2eWorkers(): number {
  if (process.env.TEST_WORKER_INDEX !== undefined) return 1;
  const { workers, source } = testWorkers();
  const free = freeTestPorts();
  if (free < 1) {
    throw new Error('e2e: no free test port in 3101–3119 for a seeded master; stop other test servers first');
  }
  const cap = Math.max(1, free - RESERVED_PORTS);
  if (workers > cap) {
    console.log(`e2e: ${cap} worker(s), not ${workers} (${source}): only ${free} free test port(s) in 3101–3119`);
    return cap;
  }
  return workers;
}

/**
 * The Chromium to launch (task VM-92): `VIBEM_E2E_CHROMIUM`, else the pinned revision when it is installed, else the
 * newest headless shell (or full Chromium) found in `PLAYWRIGHT_BROWSERS_PATH` or a node's Playwright tools — a run
 * container has the node's Playwright version, not this pin. Undefined = Playwright's own lookup (and its error).
 */
function chromiumPath(): string | undefined {
  if (process.env.VIBEM_E2E_CHROMIUM) return process.env.VIBEM_E2E_CHROMIUM;
  try {
    if (existsSync(chromium.executablePath())) return undefined;
  } catch {
    // no pinned browser registered: look around
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, '/vibem/tools/.browsers', '/vibem/tools']
    .filter((r): r is string => !!r && existsSync(r))
    .flatMap((r) => [r, ...readdirSync(r).map((d) => join(r, d))]);
  const candidates: { rev: number; path: string }[] = [];
  const seen = new Set<string>();
  const scan = (dir: string, depth: number) => {
    if (depth > 3 || seen.has(dir) || !existsSync(dir)) return;
    seen.add(dir);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const e of entries) {
      const m = /^(chromium_headless_shell|chromium)-(\d+)$/.exec(e);
      if (!m) {
        if (e === 'browsers' || e === 'current') scan(join(dir, e), depth + 1);
        continue;
      }
      const shell = m[1] === 'chromium_headless_shell';
      for (const arch of ['linux-arm64', 'linux64', 'linux']) {
        const exe = shell
          ? join(dir, e, `chrome-headless-shell-${arch}`, 'chrome-headless-shell')
          : join(dir, e, `chrome-${arch}`, 'chrome');
        // Headless shells first (what headless Playwright launches), then the newest revision.
        if (existsSync(exe)) candidates.push({ rev: Number(m[2]) * 2 + (shell ? 1 : 0), path: exe });
      }
    }
  };
  for (const r of roots) scan(r, 0);
  return candidates.sort((a, b) => b.rev - a.rev)[0]?.path;
}
const executablePath = chromiumPath();

const workers = e2eWorkers();

/**
 * The timeout multiplier (task VM-560). Computed once in the main process and handed to the workers through the
 * environment: a worker loads this config too, but sees itself as one worker. An explicit `VIBEM_E2E_LOAD` wins.
 */
function e2eLoadFactor(): number {
  const set = Number(process.env.VIBEM_E2E_LOAD);
  if (Number.isFinite(set) && set >= 1) return set;
  const load = e2eLoad(workers, testCpus().cpus);
  process.env.VIBEM_E2E_LOAD = String(load);
  if (load > 1) console.log(`e2e: ${workers} worker(s) on ${testCpus().cpus} CPU(s): timeouts x${load}`);
  return load;
}
const load = e2eLoadFactor();

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  workers,
  // Rerun only what failed, once (owner 2026-12-02): pass on the retry = flaky, fail again = failure.
  retries: Number(process.env.VIBEM_E2E_RETRIES ?? 1),
  // Seconds a test (expect) may take alone, stretched by the load of the parallel workers (VM-560).
  timeout: Math.round(30_000 * load),
  expect: { timeout: Math.round(8_000 * load) },
  // VIBEM_E2E_JSON: also a JSON report (scripts/e2e-select.mjs reads flaky tests from it for the gate summary).
  reporter: process.env.VIBEM_E2E_JSON ? [['list'], ['json', { outputFile: process.env.VIBEM_E2E_JSON }]] : [['list']],
  outputDir: '/var/tmp/VibeMachine-shots/e2e-results',
  use: {
    // A single action (click, fill, waitFor, waitForEvent…) never waits longer than a short test alone (VM-1467):
    // without it a click on a hidden element waited for the whole test budget (13.5 min twice in the Nightly gate).
    actionTimeout: Math.round(30_000 * load),
    headless: true,
    trace: 'off',
    colorScheme: process.env.VIBEM_E2E_SCHEME === 'dark' ? 'dark' : 'light',
    // Another cached Chromium than the pinned one (e.g. inside a run container), see chromiumPath().
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1280, height: 860 } } },
    {
      name: 'phone',
      // Tags (VM-1428): `@both` and `@phone` tests also run at 390 px; untagged ones and `@smoke` alone are desktop-only.
      grep: /@phone|@both/,
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    },
  ],
});
