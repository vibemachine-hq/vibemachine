// DockerRunControl against real Docker (task 184): `VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/run-control.it.test.ts`.
// A run container (alpine, memory-capped) with a background sleep: pause freezes it, resume continues, a limit change
// is visible in inspect, a process is killed by pid, a labelled child container is stopped and removed, a foreign
// container is refused. Everything is removed afterwards.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRunControl } from '../src/docker/run-control.js';
import { DockerRuntime } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const RUN = `01RC${tag}0000000000000000`.slice(0, 26);
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

afterAll(() => {
  if (!enabled) return;
  const ids = docker('ps', '-aq', '--filter', `label=vibem.it=${tag}`).split('\n').filter(Boolean);
  if (ids.length) docker('rm', '-f', ...ids);
});

describe.skipIf(!enabled)('DockerRunControl against Docker (task 184)', () => {
  it('pause/resume, live limits, kill by pid, stop a child container', { timeout: 120_000 }, async () => {
    const rt = new DockerRuntime({ defaultLimits: { memoryMb: 64, cpus: 0.5, pids: 64 } });
    const h = await rt.start({
      runId: RUN,
      image: 'alpine:latest',
      argv: ['sh', '-c', 'sleep 300 & echo started; while true; do sleep 1; done'],
      env: {},
      cwd: '/tmp',
      user: '1000:1000',
      labels: { 'vibem.it': tag },
    });
    const control = new DockerRunControl(new DockerEngine({ timeoutMs: 30_000 }));
    try {
      await control.pause(RUN);
      expect(docker('inspect', '-f', '{{.State.Paused}}', h.id)).toBe('true');
      await control.pause(RUN); // idempotent
      await control.resume(RUN);
      expect(docker('inspect', '-f', '{{.State.Paused}}', h.id)).toBe('false');

      await control.update(RUN, { cpus: 0.25, memoryMb: 96 });
      expect(
        docker('inspect', '-f', '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}', h.id),
      ).toBe(`250000000 ${96 * 1024 * 1024} ${96 * 1024 * 1024}`);

      const sleeper = 'ps -o pid,args | awk \'$2 == "sleep" && $3 == "300" { print $1 }\'';
      const pid = Number(docker('exec', h.id, 'sh', '-c', sleeper));
      expect(pid).toBeGreaterThan(1);
      expect(await control.kill(RUN, pid, { graceMs: 2000 })).toBe('exited');
      expect(docker('exec', h.id, 'sh', '-c', sleeper)).toBe('');
      await expect(control.kill(RUN, 31999, {})).rejects.toThrow(/no process 31999/);

      // A child container of the run (a test stack) and a foreign one.
      const child = docker(
        'run',
        '-d',
        '--memory',
        '32m',
        '--name',
        `vibem-test-child-${tag.toLowerCase()}`,
        '--label',
        `vibem.run=${RUN}`,
        '--label',
        `vibem.it=${tag}`,
        'alpine:latest',
        'sleep',
        '300',
      );
      const foreign = docker(
        'run',
        '-d',
        '--memory',
        '32m',
        '--name',
        `vibem-test-foreign-${tag.toLowerCase()}`,
        '--label',
        `vibem.it=${tag}`,
        'alpine:latest',
        'sleep',
        '300',
      );
      await expect(control.stopChild(RUN, foreign.slice(0, 12))).rejects.toThrow(/not a child container/);
      expect(await control.stopChild(RUN, child.slice(0, 12))).toBe(`vibem-test-child-${tag.toLowerCase()}`);
      expect(docker('ps', '-aq', '--filter', `id=${child}`)).toBe('');
    } finally {
      await h.stop(0).catch(() => undefined);
    }
  });
});
