// Startup budget (task 197; tightened by task 227 / decision 43): `vibem --version` from the bundled bin
// (dist/bundle/vibem.mjs, what `vibem` runs in the images) stays under 100 ms warm on the Pi (measured idle: ~50 ms;
// the unbundled dist/bin.js took ~200 ms). `bench.mjs` measures cold/warm against a master; `pnpm perf` (serial, in the
// gate) tracks it against the baseline. The host is shared (parallel test files, builds, other agents) and load only
// ever adds time, so the test passes as soon as one run after a warm-up is within budget and keeps trying for up to
// 20 s while the host is busy. With every CPU taken (VIBEM_TEST_WORKERS = CPUs, VM-538) no run gets under 100 ms and a
// budget scaled by load is noise, so a host that is still busy at the end — a bare `node -e 0` started between the
// runs takes over 1.5× its idle time (median) — skips the check and leaves it to `pnpm perf`. On a quiet host a real
// regression (an eager heavy import) is slow in every run and still fails.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bundle/vibem.mjs', import.meta.url));
const BUDGET_MS = 100;
/** A bare `node -e 0` on an idle host (Pi 5 and amd64: 30–40 ms). */
const BARE_IDLE_MS = 40;
/** Busy: the median bare node start is over 1.5× the idle one. */
const BUSY_FACTOR = 1.5;

const time = (args: string[]): { ms: number; status: number | null; stdout: string } => {
  const start = performance.now();
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { ms: performance.now() - start, status: res.status, stdout: res.stdout };
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('startup time', () => {
  it.skipIf(!existsSync(bin))(
    'vibem --version runs in < 100 ms (bundled bin; a busy host leaves it to pnpm perf)',
    (ctx) => {
      const run = () => {
        const res = time([bin, '--version']);
        expect(res.status).toBe(0);
        expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
        return res.ms;
      };
      run(); // warm-up: file cache and the compile cache
      const times: number[] = [];
      const bare: number[] = [];
      const until = performance.now() + 20_000;
      while (times.length < 3 || (Math.min(...times) >= BUDGET_MS && performance.now() < until)) {
        times.push(run());
        bare.push(time(['-e', '0']).ms);
      }
      const ms = (xs: number[]) =>
        `${xs.length} runs, the first ${xs
          .slice(0, 8)
          .map((t) => Math.round(t))
          .join(', ')}`;
      const note = `vibem --version: ${ms(times)} ms; bare node: ${ms(bare)} ms (median ${Math.round(median(bare))})`;
      if (Math.min(...times) >= BUDGET_MS && median(bare) > BARE_IDLE_MS * BUSY_FACTOR) {
        ctx.skip(`host busy, startup not measurable (pnpm perf measures it): ${note}`);
      }
      expect(Math.min(...times), note).toBeLessThan(BUDGET_MS);
    },
    30_000,
  );
});
