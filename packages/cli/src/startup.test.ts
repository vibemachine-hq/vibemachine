// Startup budget (task 197; tightened by task 227 / decision 43): `vibem --version` from the bundled bin
// (dist/bundle/vibem.mjs, what `vibem` runs in the images) stays under 100 ms warm on the Pi (measured idle: ~50 ms;
// the unbundled dist/bin.js took ~200 ms). `bench.mjs` measures cold/warm against a master; `pnpm perf` (serial, in the
// gate) tracks it against the baseline. The host is shared (parallel test files, builds, other agents) and load only
// ever adds time, so the test passes as soon as one run after a warm-up is within budget and keeps trying for up to
// 20 s while the host is busy. With every CPU taken (VIBEM_TEST_WORKERS = CPUs, VM-538) no run gets under 100 ms, so
// then it compares with a bare `node -e 0` started right after each run, which the load slows alike: the median of
// `vibem --version` stays under MAX_RATIO × the median bare start (measured 2–2.5× idle and under full load on amd64;
// an eager heavy import made it ~4×). A real regression is slow in every run and against the bare start, and fails.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bundle/vibem.mjs', import.meta.url));
const BUDGET_MS = 100;
/** On a busy host: `vibem --version` (median) at most this many times a bare node start (median). */
const MAX_RATIO = 3;

const time = (args: string[]): { ms: number; status: number | null; stdout: string } => {
  const start = performance.now();
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { ms: performance.now() - start, status: res.status, stdout: res.stdout };
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('startup time', () => {
  it.skipIf(!existsSync(bin))(
    'vibem --version runs in < 100 ms (bundled bin; on a busy host < 3× a bare node start)',
    () => {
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
      if (Math.min(...times) < BUDGET_MS) return;
      // Busy all along: against the bare node start, which the same load slows.
      expect(median(times) / median(bare), `${note}; vibem median ${Math.round(median(times))} ms`).toBeLessThan(
        MAX_RATIO,
      );
    },
    30_000,
  );
});
