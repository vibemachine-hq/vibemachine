// Seed tool catalog on a real node (task 296): VIBEM_IT_NIX=1 pnpm vitest run packages/node/test/catalog.it.test.ts
// Installs every `nix` seed entry into a fresh store (the nixpkgs revision of the config default), runs each smoke
// command in a session container of the run image as its default user and writes a report table to
// $VIBEM_IT_REPORT (default /var/tmp/vibem-catalog-report.md). Entries marked `unavailable` for this architecture
// must fail, all others must pass. Downloads a few GB into /var/tmp (removed afterwards).
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_NIXPKGS_REVISION } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { CATALOG_SEED } from '../src/catalog.js';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { containerNixRunner, NixManager, nixArch } from '../src/nix.js';

const enabled = process.env.VIBEM_IT_NIX === '1';
const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';
const report = process.env.VIBEM_IT_REPORT ?? '/var/tmp/vibem-catalog-report.md';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 1024, cpus: 2, pids: 512 } });
let tmp = '';

afterAll(async () => {
  if (!enabled || !tmp) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
  execFileSync('chmod', ['-R', 'u+w', tmp]);
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('seed catalog on arm64/x86 (task 296)', () => {
  it('every nix seed entry installs and passes its smoke test', async () => {
    tmp = await mkdtemp('/var/tmp/vibem-catalog-it-');
    const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
    await data.init();
    const nix = new NixManager({
      storeDir: data.path('nix'),
      runner: containerNixRunner({
        runtime: rt,
        image,
        storeDir: data.path('nix'),
        user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      }),
      log: (m) => console.log(m),
    });
    const arch = nixArch() as 'aarch64' | 'x86_64';
    const entries = CATALOG_SEED.filter((e) => e.source === 'nix');
    const started = Date.now();
    const res = await nix.converge({
      revision: DEFAULT_NIXPKGS_REVISION,
      profiles: [{ scope: 'shared', attrs: entries.map((e) => e.attr!) }],
    });
    const failedInstall = new Map(res.profiles[0]!.failed.map((f) => [f.attr, f.error]));
    const versions = new Map(res.profiles[0]!.packages.map((p) => [p.attr, p.version]));

    // One session runs every smoke command; each prints a result line.
    const s = await data.sessionData({});
    const script = entries
      .map(
        (e) =>
          `if out=$( (${e.smoke}) 2>&1 </dev/null ); then echo "OK ${e.name}"; else echo "FAIL ${e.name} $(printf %s "$out" | head -c 200 | tr '\\n' ' ')"; fi`,
      )
      .join('\n');
    const h = await rt.start({
      runId: `01CT${tag}`.padEnd(26, '0'),
      image,
      argv: ['sh', '-c', script],
      env: { ...s.env, HOME: '/tmp' },
      cwd: '/tmp',
      user: '1000:1000',
      mounts: s.mounts,
      labels: { 'vibem.it': tag },
    });
    const out: string[] = [];
    for await (const l of h.output()) out.push(l);
    await h.wait();
    const smoke = new Map<string, string>();
    for (const l of out) {
      const m = /^(OK|FAIL) (\S+) ?(.*)$/.exec(l);
      if (m) smoke.set(m[2]!, m[1] === 'OK' ? 'ok' : `fail: ${m[3]}`);
    }

    const rows = entries.map((e) => {
      const install = failedInstall.has(e.attr!) ? `fail: ${failedInstall.get(e.attr!)!.slice(0, 120)}` : 'ok';
      return { e, install, version: versions.get(e.attr!) ?? '-', smoke: smoke.get(e.name) ?? 'not run' };
    });
    const du = execFileSync('du', ['-sm', data.path('nix')], { encoding: 'utf8' }).split('\t')[0];
    await writeFile(
      report,
      [
        `# Seed catalog check (${arch}, nixpkgs ${DEFAULT_NIXPKGS_REVISION.slice(0, 12)}, ${new Date().toISOString()})`,
        '',
        `Store after installing everything: ${du} MB; ${Math.round((Date.now() - started) / 1000)} s.`,
        '',
        '| Entry | Attr | Version | Install | Smoke |',
        '|---|---|---|---|---|',
        ...rows.map(
          (r) => `| ${r.e.name} | ${r.e.attr} | ${r.version} | ${r.install} | ${r.smoke.replace(/\|/g, '/')} |`,
        ),
        '',
      ].join('\n'),
    );
    console.log(`report: ${report}`);
    const expectedBroken = new Set(entries.filter((e) => e.unavailable?.includes(arch)).map((e) => e.name));
    const broken = rows.filter((r) => r.install !== 'ok' || r.smoke !== 'ok').map((r) => r.e.name);
    expect(
      broken.filter((n) => !expectedBroken.has(n)),
      `see ${report}`,
    ).toEqual([]);
  }, 3_600_000);
});
