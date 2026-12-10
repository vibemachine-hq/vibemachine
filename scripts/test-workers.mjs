// Test parallelism (task VM-530, DECISIONS 2026-12-02): one knob, `VIBEM_TEST_WORKERS`, for vitest workers and
// Playwright e2e / click-QA workers. Default = the CPUs this process may use (cgroup CPU quota of the run, else
// os.availableParallelism()), at most the run's CPU limit the node exports as `VIBEM_RUN_CPUS` (VM-1041); on a small
// host (< 10 GiB memory for this process) at most 3, as before; else at most one per 1.25 GiB above 1 GiB (VM-1490:
// workers are reused across files and grow). An explicit positive integer overrides all of them.
// `node scripts/test-workers.mjs` prints the count and where it came from.
import { readFileSync } from 'node:fs';
import { availableParallelism, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';

/** Below this much memory a host counts as small: the old fixed vitest limit (3 workers) stays its default. */
export const SMALL_HOST_BYTES = 10 * 1024 ** 3;
export const SMALL_HOST_WORKERS = 3;
/**
 * Memory per vitest worker (task VM-1490): workers are reused across files (isolate: false) and grow to ~1 GiB each
 * over a full run; 1 GiB stays for the vitest main process and the OS.
 */
export const WORKER_BYTES = 1.25 * 1024 ** 3;
export const RESERVED_BYTES = 1024 ** 3;

/** Workers that fit in `memory` bytes, at least 1. */
export function memoryWorkers(memory) {
  return Math.max(1, Math.floor((memory - RESERVED_BYTES) / WORKER_BYTES));
}

const readOr = (read, path) => {
  try {
    return read(path, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** CPUs of the cgroup quota (v2 `cpu.max`, v1 `cfs_quota_us/cfs_period_us`), rounded up; undefined = no quota. */
export function cgroupCpus(read = readFileSync) {
  const v2 = readOr(read, '/sys/fs/cgroup/cpu.max');
  if (v2) {
    const [quota, period] = v2.split(/\s+/);
    if (quota !== 'max' && Number(quota) > 0 && Number(period) > 0) return Math.ceil(Number(quota) / Number(period));
    return undefined;
  }
  const quota = Number(readOr(read, '/sys/fs/cgroup/cpu/cpu.cfs_quota_us'));
  const period = Number(readOr(read, '/sys/fs/cgroup/cpu/cpu.cfs_period_us'));
  if (quota > 0 && period > 0) return Math.ceil(quota / period);
  return undefined;
}

/** Memory this process may use: the cgroup limit (v2 `memory.max`, v1 `limit_in_bytes`) when below the host's RAM. */
export function memoryBytes(read = readFileSync, total = totalmem()) {
  for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    const n = Number(readOr(read, path));
    if (Number.isFinite(n) && n > 0 && n < total) return n;
  }
  return total;
}

/**
 * CPUs this process may use: the cgroup quota when below the host's, else `os.availableParallelism()`; at most the
 * run's CPU limit `VIBEM_RUN_CPUS` (set by the VibeMachine node in runs, VM-1041: the quota may be absent or wider).
 * @param {{ cpus?: number | undefined, available?: number }} [probe] (tests)
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ cpus: number, source: string }}
 */
export function testCpus(probe = {}, env = process.env) {
  const available = probe.available ?? availableParallelism();
  const quota = 'cpus' in probe ? probe.cpus : cgroupCpus();
  const cpus = Math.max(1, Math.min(available, quota ?? available));
  const run = Math.floor(Number(env.VIBEM_RUN_CPUS?.trim() || NaN));
  if (Number.isFinite(run) && run >= 1 && run < cpus) return { cpus: run, source: 'run CPU limit' };
  return { cpus, source: quota !== undefined && quota < available ? 'CPU quota' : 'CPUs' };
}

/**
 * Busy processes per e2e worker: its Playwright worker, its seeded master and its Chromium (browser + renderer).
 * Measured on an 8-CPU node (VM-560): tests taking 5–11 s alone took > 30 s with 8 workers, i.e. ~3x slower.
 */
export const E2E_PROCS_PER_WORKER = 3;
/** Never stretch timeouts more than this: a hang still fails in reasonable time. */
export const E2E_MAX_LOAD = 4;

/**
 * How much slower an e2e test runs with `workers` parallel workers on `cpus` CPUs than alone (task VM-560):
 * `workers × E2E_PROCS_PER_WORKER / cpus`, at least 1 (fewer busy processes than CPUs), at most E2E_MAX_LOAD,
 * rounded to a tenth. The e2e config multiplies the test and expect timeouts with it.
 * @param {number} workers
 * @param {number} cpus
 */
export function e2eLoad(workers, cpus) {
  const raw = (Math.max(1, workers) * E2E_PROCS_PER_WORKER) / Math.max(1, cpus);
  return Math.round(Math.min(E2E_MAX_LOAD, Math.max(1, raw)) * 10) / 10;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ cpus?: number | undefined, available?: number, memory?: number }} [probe] (tests)
 * @returns {{ workers: number, source: string }}
 */
export function testWorkers(env = process.env, probe = {}) {
  const raw = env.VIBEM_TEST_WORKERS?.trim();
  if (raw) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`VIBEM_TEST_WORKERS must be a positive integer, got "${raw}"`);
    return { workers: n, source: 'VIBEM_TEST_WORKERS' };
  }
  const { cpus, source } = testCpus(probe, env);
  const memory = probe.memory ?? memoryBytes();
  if (memory < SMALL_HOST_BYTES && cpus > SMALL_HOST_WORKERS) {
    return { workers: SMALL_HOST_WORKERS, source: `${source} ${cpus}, small host (< 10 GiB): ${SMALL_HOST_WORKERS}` };
  }
  const byMemory = memoryWorkers(memory);
  if (byMemory < cpus) {
    const gib = Math.round((memory / 1024 ** 3) * 10) / 10;
    return { workers: byMemory, source: `${source} ${cpus}, memory ${gib} GiB: ${byMemory}` };
  }
  return { workers: cpus, source };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { workers, source } = testWorkers();
  console.log(`${workers} (${source})`);
}
