/** Types of scripts/test-workers.mjs (task VM-530). */
export const SMALL_HOST_BYTES: number;
export const SMALL_HOST_WORKERS: number;
export function cgroupCpus(read?: (path: string, enc: 'utf8') => string): number | undefined;
export function memoryBytes(read?: (path: string, enc: 'utf8') => string, total?: number): number;
export function testWorkers(
  env?: Record<string, string | undefined>,
  probe?: { cpus?: number | undefined; available?: number; memory?: number },
): { workers: number; source: string };
