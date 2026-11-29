// Real Docker check of owner root terminals (task 533): VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/root-terminal.it.test.ts
// Uses the local vibemachine-run:latest image (apt needs the network: Debian mirrors). Containers are memory-capped,
// labelled and removed.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 384, cpus: 1, pids: 256 } });
const IMAGE = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';

afterAll(() => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
});

/** A workspace-terminal-like container: the image's user idles, shells are exec'd into it. */
const idle = (n: string, rootShell: boolean) =>
  rt.start({
    runId: `01IT${tag}${n}`,
    image: IMAGE,
    argv: ['sleep', 'infinity'],
    env: {},
    cwd: '/tmp',
    labels: { 'vibem.it': tag, 'vibem.kind': 'terminal' },
    ...(rootShell ? { rootShell: true } : {}),
  });

const exec = (id: string, user: string, script: string) =>
  execFileSync('docker', ['exec', '-u', user, id, 'sh', '-c', script], { encoding: 'utf8', timeout: 240_000 });

describe.skipIf(!enabled)('owner root terminal (task 533)', () => {
  it(
    'root shell runs apt-get update/install and su; a normal terminal and its root exec keep no capabilities',
    { timeout: 300_000 },
    async () => {
      const root = await idle('R', true);
      try {
        const out = exec(
          root.id,
          '0',
          'apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends jq >/dev/null && jq --version && su -s /bin/sh -c id nobody',
        );
        expect(out).toMatch(/^jq-/m);
        expect(out).toMatch(/uid=65534\(nobody\)/);
      } finally {
        await root.stop(1000);
      }
      const plain = await idle('P', false);
      try {
        // The image's user and even a root exec into a normal container have no effective capabilities.
        expect(exec(plain.id, '1000', 'grep CapEff /proc/self/status')).toMatch(/CapEff:\s+0{16}/);
        expect(exec(plain.id, '0', 'grep CapEff /proc/self/status')).toMatch(/CapEff:\s+0{16}/);
      } finally {
        await plain.stop(1000);
      }
    },
  );
});
