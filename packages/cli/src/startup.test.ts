// Startup budget (task 197; tightened by task 227 / decision 43): `vibem --version` from the bundled bin
// (dist/bundle/vibem.mjs, what `vibem` runs in the images) stays under 100 ms warm on the Pi (measured idle: ~50 ms;
// the unbundled dist/bin.js took ~200 ms). `bench.mjs` measures cold/warm against a master; `pnpm perf` tracks it
// against the baseline. The host is shared (parallel test files, builds, other agents) and load only ever adds time, so
// the test passes as soon as one run after a warm-up is within budget and keeps trying for up to 20 s while the host is
// busy. With every CPU taken (VIBEM_TEST_WORKERS = CPUs, VM-538) no run gets under 100 ms, so the budget is scaled by
// the load seen at the same moment: a bare `node -e 0` started between the runs, measured against what it takes idle
// (BARE_IDLE_MS). A real regression (an eager heavy import) costs a multiple of the bare start and still fails.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bundle/vibem.mjs', import.meta.url));
const BUDGET_MS = 100;
/** A bare `node -e 0` on an idle host (Pi 5 and amd64: 30–40 ms); slower than this means the host is busy. */
const BARE_IDLE_MS = 40;

/** The budget for the host's load: 100 ms, stretched by how much slower than idle a bare node start is now. */
function scaledBudget(bareMinMs: number): number {
  return BUDGET_MS * Math.max(1, bareMinMs / BARE_IDLE_MS);
}

const time = (args: string[]): { ms: number; status: number | null; stdout: string } => {
  const start = performance.now();
  const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { ms: performance.now() - start, status: res.status, stdout: res.stdout };
};

describe('startup time', () => {
  it('the budget only grows with load', () => {
    expect(scaledBudget(20)).toBe(100);
    expect(scaledBudget(40)).toBe(100);
    expect(scaledBudget(120)).toBe(300);
  });

  it.skipIf(!existsSync(bin))(
    'vibem --version runs in < 100 ms (bundled bin; budget scaled by host load)',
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
      const budget = () => scaledBudget(Math.min(...bare));
      const until = performance.now() + 20_000;
      while (times.length < 3 || (Math.min(...times) >= budget() && performance.now() < until)) {
        times.push(run());
        bare.push(time(['-e', '0']).ms);
      }
      const ms = (xs: number[]) =>
        `${xs.length} runs, the first ${xs
          .slice(0, 8)
          .map((t) => Math.round(t))
          .join(', ')}`;
      expect(
        Math.min(...times),
        `vibem --version: ${ms(times)} ms; bare node: ${ms(bare)} ms; budget ${Math.round(budget())} ms`,
      ).toBeLessThan(budget());
    },
    30_000,
  );
});
