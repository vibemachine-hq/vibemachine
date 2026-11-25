// Real Docker check of the run monitor (tasks 183, 261): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/run-monitor.it.test.ts
// A container started like a run (vibemachine-run:dev, uid 1000, every capability dropped) runs a listening server;
// the monitor maps the port to the server's process, which needs the exec to run as the container's user.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { RunMonitor } from '../src/run-monitor.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const runId = `01ITMON${tag}${'0'.repeat(26 - 7 - tag.length)}`;

afterAll(() => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
});

describe.skipIf(!enabled)('run monitor against Docker (task 261)', () => {
  it('maps a listening port to its process in a cap-dropped uid-1000 run container; processes sorted by pid', async () => {
    const rt = new DockerRuntime();
    const h = await rt.start({
      runId,
      image: 'vibemachine-run:dev',
      argv: ['sh', '-c', 'python3 -m http.server 8000 --bind 0.0.0.0 & sleep 600'],
      env: {},
      cwd: '/tmp',
      user: '1000:1000',
      network: 'none',
      limits: { memoryMb: 128, cpus: 0.5, pids: 64 },
      labels: { 'vibem.it': tag },
    });
    try {
      const monitor = new RunMonitor(new DockerEngine({ timeoutMs: 15_000 }));
      let snap = await monitor.snapshot(runId);
      for (let i = 0; i < 40 && !snap.ports.some((p) => p.port === 8000 && p.pid !== null); i++) {
        await new Promise((r) => setTimeout(r, 250));
        snap = await monitor.snapshot(runId);
      }
      expect(snap.error).toBeNull();
      const port = snap.ports.find((p) => p.port === 8000);
      expect(port?.pid).toEqual(expect.any(Number));
      expect(snap.processes.find((p) => p.pid === port!.pid)?.cmd).toMatch(/http\.server 8000/);
      const pids = snap.processes.map((p) => p.pid);
      expect(pids).toEqual([...pids].sort((a, b) => a - b));
    } finally {
      await h.stop(1000);
    }
  }, 120_000);
});
