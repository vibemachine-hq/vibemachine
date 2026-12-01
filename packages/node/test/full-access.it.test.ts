// Real Docker check of full machine access (task VM-36): VIBEM_IT_DOCKER=1 pnpm vitest run
// packages/node/test/full-access.it.test.ts. A full-access run is container root with Docker's default capabilities, so
// apt-get installs a package and su works; a plain root run keeps only the package-manager capabilities. Uses the local
// vibemachine-run:latest image (apt needs the network: Debian mirrors). Containers are memory-capped and removed.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 384, cpus: 1, pids: 256 } });
const IMAGE = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';

afterAll(() => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=it.full-access=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
});

async function run(n: string, fullAccess: boolean, script: string): Promise<{ out: string; code: number | null }> {
  const h = await rt.start({
    runId: `01IT${tag}${n}`,
    image: IMAGE,
    argv: ['sh', '-c', script],
    env: {},
    cwd: '/tmp',
    user: '0:0',
    labels: { 'it.full-access': tag },
    ...(fullAccess ? { fullAccess: true } : {}),
  });
  const lines: string[] = [];
  for await (const l of h.output()) lines.push(l);
  return { out: lines.join('\n'), code: (await h.wait()).exitCode };
}

describe.skipIf(!enabled)('full machine access in Docker (task VM-36)', () => {
  it(
    'a full-access root run installs a package with apt and keeps the default capability set',
    { timeout: 300_000 },
    async () => {
      const full = await run(
        'F',
        true,
        'apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends jq >/dev/null && jq --version && ' +
          'grep CapEff /proc/self/status && su -s /bin/sh -c id nobody',
      );
      expect(full.code, full.out).toBe(0);
      expect(full.out).toMatch(/^jq-/m);
      // Docker's default set (0x00000000a80425fb), not the narrow root-run set.
      expect(full.out).toMatch(/CapEff:\s+00000000a80425fb/);
      expect(full.out).toMatch(/uid=65534\(nobody\)/);
      // Without the mode: root with only the package-manager capabilities and no-new-privileges.
      const plain = await run('P', false, 'grep CapEff /proc/self/status; grep NoNewPrivs /proc/self/status');
      expect(plain.out).not.toMatch(/CapEff:\s+00000000a80425fb/);
      expect(plain.out).toMatch(/NoNewPrivs:\s+1/);
    },
  );
});
