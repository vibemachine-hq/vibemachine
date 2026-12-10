/** Types of scripts/test-workers.mjs (task VM-530). */
export const SMALL_HOST_BYTES: number;
export const SMALL_HOST_WORKERS: number;
export const WORKER_BYTES: number;
export const RESERVED_BYTES: number;
export function memoryWorkers(memory: number): number;
export function cgroupCpus(read?: (path: string, enc: 'utf8') => string): number | undefined;
export function memoryBytes(read?: (path: string, enc: 'utf8') => string, total?: number): number;
export function testWorkers(
  env?: Record<string, string | undefined>,
  probe?: { cpus?: number | undefined; available?: number; memory?: number },
): { workers: number; source: string };
export function testCpus(
  probe?: { cpus?: number | undefined; available?: number },
  env?: Record<string, string | undefined>,
): { cpus: number; source: string };
export const E2E_PROCS_PER_WORKER: number;
export const E2E_MAX_LOAD: number;
export function e2eLoad(workers: number, cpus: number): number;
