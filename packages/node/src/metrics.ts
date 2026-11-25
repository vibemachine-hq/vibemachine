import { readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import type { NodeHeartbeat } from '@vibem/shared';

const MB = 1024 * 1024;

/**
 * A basic heartbeat from the OS (load, RAM, disk of `/`, SoC temperature). The full collector (docker, CLIs,
 * accounts, devices, throttling) is task 31; it replaces this function.
 */
export async function basicHeartbeat(root = '/'): Promise<NodeHeartbeat> {
  const load = loadavg().map((l) => Math.round(l * 100) / 100);
  const cores = Math.max(1, cpus().length);
  const hb: NodeHeartbeat = {
    cpu: Math.min(100, Math.round(((load[0] ?? 0) / cores) * 100)),
    load,
    ram: { total_mb: Math.round(totalmem() / MB), free_mb: Math.round(freemem() / MB) },
    running_runs: [],
  };
  try {
    const fs = await statfs(root);
    hb.disk = { total_mb: Math.round((fs.blocks * fs.bsize) / MB), free_mb: Math.round((fs.bavail * fs.bsize) / MB) };
  } catch {
    // no disk info
  }
  try {
    const milli = Number((await readFile('/sys/class/thermal/thermal_zone0/temp', 'utf8')).trim());
    hb.temperature = Number.isFinite(milli) ? Math.round(milli / 100) / 10 : null;
  } catch {
    hb.temperature = null;
  }
  return hb;
}
