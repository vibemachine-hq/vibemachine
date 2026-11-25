// Startup budget (task 197; tightened by task 227 / decision 43): `vibem --version` from the bundled bin
// (dist/bundle/vibem.mjs, what `vibem` runs in the images) stays under 100 ms warm on the Pi (measured idle: ~50 ms;
// the unbundled dist/bin.js took ~200 ms). `bench.mjs` measures cold/warm against a master. The host is shared (parallel test files, builds, other agents) and load only ever adds time, so the test
// passes as soon as one run after a warm-up is within budget and keeps trying for up to 20 s while the host is busy.
// A real regression (an eager heavy import) is slow in every run and still fails.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const bin = fileURLToPath(new URL('../dist/bundle/vibem.mjs', import.meta.url));
const BUDGET_MS = 100;

describe('startup time', () => {
  it.skipIf(!existsSync(bin))(
    'vibem --version runs in < 100 ms (bundled bin)',
    () => {
      const run = () => {
        const start = performance.now();
        const res = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
        const ms = performance.now() - start;
        expect(res.status).toBe(0);
        expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
        return ms;
      };
      run(); // warm-up: file cache and the compile cache
      const times: number[] = [];
      const until = performance.now() + 20_000;
      while (times.length < 3 || (Math.min(...times) >= BUDGET_MS && performance.now() < until)) times.push(run());
      expect(Math.min(...times), `runs: ${times.map((t) => Math.round(t)).join(', ')} ms`).toBeLessThan(BUDGET_MS);
    },
    30_000,
  );
});
