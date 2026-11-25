// CLI start-up benchmark (task 227, decision 43): runs the bundled CLI N times per command and checks the budgets
// (cold ≤ 150 ms = first run with an empty compile cache, warm median ≤ 100 ms).
// Usage: node bench.mjs [--runs 20] [--bin dist/bundle/vibem.mjs] [--api URL] [-- <command words>…]
// With --api (token in VIBEM_TOKEN) the default commands also include `project ls`, and `task ls` with VIBEM_PROJECT.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const BUDGET = { coldMs: 150, warmMs: 100 };

const { values, positionals } = parseArgs({
  options: {
    runs: { type: 'string', default: '20' },
    bin: { type: 'string', default: join(dirname(fileURLToPath(import.meta.url)), 'dist', 'bundle', 'vibem.mjs') },
    api: { type: 'string' },
  },
  allowPositionals: true,
});
const runs = Number(values.runs);
const commands = positionals.length
  ? [positionals]
  : [
      ['--version'],
      ...(values.api ? [['project', 'ls']] : []),
      ...(values.api && process.env.VIBEM_PROJECT ? [['task', 'ls', '--all']] : []),
    ];

const cache = mkdtempSync(join(tmpdir(), 'vibem-bench-'));
const env = { ...process.env, XDG_CACHE_HOME: cache, ...(values.api ? { VIBEM_API: values.api } : {}) };
const once = (args) => {
  const t = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [values.bin, ...args], { env, encoding: 'utf8' });
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  if (r.status !== 0) throw new Error(`vibem ${args.join(' ')} exited ${r.status}: ${r.stderr.trim()}`);
  return ms;
};

let failed = false;
try {
  for (const args of commands) {
    rmSync(join(cache, 'vibem'), { recursive: true, force: true });
    const cold = once(args);
    const warm = Array.from({ length: runs }, () => once(args)).sort((a, b) => a - b);
    const median = warm[Math.floor(warm.length / 2)];
    const p95 = warm[Math.min(warm.length - 1, Math.floor(warm.length * 0.95))];
    const ok = cold <= BUDGET.coldMs && median <= BUDGET.warmMs;
    failed ||= !ok;
    console.log(
      `vibem ${args.join(' ').padEnd(20)} cold ${cold.toFixed(0).padStart(4)} ms  warm median ${median.toFixed(0).padStart(4)} ms  p95 ${p95.toFixed(0).padStart(4)} ms  ${ok ? 'ok' : `OVER BUDGET (cold ≤ ${BUDGET.coldMs}, warm ≤ ${BUDGET.warmMs})`}`,
    );
  }
} finally {
  rmSync(cache, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
