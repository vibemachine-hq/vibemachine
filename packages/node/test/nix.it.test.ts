// Real Nix on this node (SPEC §17.32, task 297): VIBEM_IT_NIX=1 pnpm vitest run packages/node/test/nix.it.test.ts
// Needs Docker, the run image (VIBEM_IT_RUN_IMAGE, default vibemachine-run:latest) and internet access to
// releases.nixos.org, github.com (nixpkgs) and cache.nixos.org. Downloads ~1 GB into /var/tmp (removed afterwards);
// every container is memory-capped, labelled and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { containerNixRunner, NixManager } from '../src/nix.js';

const enabled = process.env.VIBEM_IT_NIX === '1';
const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';
/** nixos-26.05 as of 2026-11-26 (channels.nixos.org/nixos-26.05/git-revision). */
const REV = process.env.VIBEM_IT_NIXPKGS ?? '0dc498bfe49baeb18b0f9891e800b53bb2603193';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 512, cpus: 1, pids: 256 } });
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
let tmp: string;

const node = async (name: string) => {
  const data = new NodeDataDir(join(tmp, name), { homes: [join(tmp, 'home')] });
  await data.init();
  const nix = new NixManager({
    storeDir: data.path('nix'),
    runner: containerNixRunner({ runtime: rt, image, storeDir: data.path('nix'), user }),
    log: (m) => console.log(`[${name}] ${m}`),
  });
  return { data, nix };
};

beforeAll(async () => {
  if (!enabled) return;
  tmp = await mkdtemp('/var/tmp/vibem-nix-it-');
});

afterAll(async () => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
  // Store paths are read-only (like a real store).
  execFileSync('chmod', ['-R', 'u+w', tmp]);
  await rm(tmp, { recursive: true, force: true });
});

async function session(data: NodeDataDir, n: string, projectId: string, script: string) {
  const s = await data.sessionData({ projectId });
  const h = await rt.start({
    runId: `01NX${tag}${n}`.padEnd(26, '0'),
    image,
    argv: ['sh', '-c', script],
    env: s.env,
    cwd: '/tmp',
    user: '1000:1000', // the run image's default user, not the node's
    mounts: s.mounts,
    labels: { 'vibem.it': tag },
  });
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return { out, exit: await h.wait() };
}

describe.skipIf(!enabled)('Nix packages on a real node (task 297)', () => {
  it('shared + project profiles; a run sees both and cannot write /nix; a second node converges; GC frees space', async () => {
    const a = await node('node-a');
    const project = '01NIXITPROJECT0000000000AA';
    const res = await a.nix.converge({
      revision: REV,
      profiles: [
        { scope: 'shared', attrs: ['ripgrep', 'ffmpeg'] },
        { scope: 'project', project_id: project, attrs: ['hello'] },
      ],
    });
    expect(res.profiles.flatMap((p) => p.failed)).toEqual([]);
    const listed = await a.nix.list();
    expect(listed.map((p) => [p.scope, p.packages.map((x) => x.attr)])).toEqual([
      ['project', ['hello']],
      ['shared', ['ffmpeg', 'ripgrep']],
    ]);
    for (const p of listed.flatMap((x) => x.packages)) {
      expect(p.revision).toBe(REV);
      expect(p.version, p.attr).toMatch(/^\d/);
    }

    const run = await session(
      a.data,
      'A',
      project,
      'rg --version | head -n1; ffmpeg -hide_banner -version | head -n1 | cut -d" " -f1-2; hello --version | head -n1; ' +
        'touch /nix/x 2>/dev/null && echo nix-writable || echo nix-ro',
    );
    expect(run.exit.exitCode, run.out.join('\n')).toBe(0);
    expect(run.out[0]).toMatch(/^ripgrep \d/);
    expect(run.out[1]).toBe('ffmpeg version');
    expect(run.out[2]).toMatch(/^hello \(GNU Hello\) \d/);
    expect(run.out[3]).toBe('nix-ro');
    // Another project sees the shared profile only.
    const other = await session(
      a.data,
      'B',
      '01NIXITOTHER00000000000000',
      'command -v hello || echo no-hello; command -v rg',
    );
    expect(other.out).toEqual(['no-hello', '/nix/var/vibem/profiles/shared/bin/rg']);

    // A second node given the same list ends with the same versions (pinned revision).
    const b = await node('node-b');
    await b.nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['ripgrep'] }] });
    const [bShared] = await b.nix.list([{ scope: 'shared' }]);
    const aRg = listed.find((p) => p.scope === 'shared')!.packages.find((x) => x.attr === 'ripgrep')!;
    expect(bShared!.packages).toEqual([aRg]);

    // Removing ffmpeg, then GC frees its closure; ripgrep keeps working (profiles are GC roots).
    await a.nix.converge({ revision: REV, profiles: [{ scope: 'shared', attrs: ['ripgrep'] }] });
    const gc = await a.nix.gc();
    expect(gc.deleted_paths).toBeGreaterThan(0);
    expect(gc.freed_mb).toBeGreaterThan(10);
    const after = await session(a.data, 'C', project, 'rg --version | head -n1; command -v ffmpeg || echo no-ffmpeg');
    expect(after.out[0]).toMatch(/^ripgrep \d/);
    expect(after.out[1]).toBe('no-ffmpeg');
  }, 1_800_000);
});
