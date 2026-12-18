// Builds the provisioning probe (task 504, SPEC §17.36) as one self-contained executable per CPU architecture: the
// probe bundled into one CommonJS file (esbuild, workspace sources through the `@vibem/source` condition), packed into
// a Node single executable application (SEA: the blob injected into a copy of the `node` binary with postject), then
// gzipped — `vibem-probe-<arch>.gz`, served by the master at /bootstrap/<token>/probe/<arch>.
//
//   node build-probe.mjs [outdir] [--arch arm64,amd64]
//
// The host's architecture uses this `node` binary on Linux; another architecture (or any on another OS: the darwin
// bundle of VM-2168 is built on macOS, the probe still runs on Linux) uses the official Node release of the same
// version, downloaded from nodejs.org and checked against its SHASUMS256.txt (cached outside the output, in
// $VIBEM_PROBE_NODE_CACHE or <tmp>/vibem-probe-node). The SEA blob carries no snapshot or code cache, so it is
// portable across architectures: no emulation needed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { arch as hostArch, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const ARCHES = { arm64: 'arm64', amd64: 'x64' };
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

async function sha256(file) {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** The Linux `node` binary for an arch: this one for the host's on Linux, else the official release (downloaded once, verified). */
async function nodeBinary(arch, cache) {
  const nodeArch = ARCHES[arch];
  if (nodeArch === hostArch() && process.platform === 'linux') return process.execPath;
  const version = process.version;
  const name = `node-${version}-linux-${nodeArch}`;
  const bin = join(cache, name, 'bin', 'node');
  if (existsSync(bin)) return bin;
  await mkdir(cache, { recursive: true });
  const base = `https://nodejs.org/dist/${version}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  const want = new RegExp(`^([0-9a-f]{64})\\s+${name}\\.tar\\.gz$`, 'm').exec(sums)?.[1];
  if (!want) throw new Error(`no checksum for ${name}.tar.gz`);
  const tarball = join(cache, `${name}.tar.gz`);
  const res = await fetch(`${base}/${name}.tar.gz`);
  if (!res.ok || !res.body) throw new Error(`download of ${name} failed: HTTP ${res.status}`);
  await pipeline(res.body, createWriteStream(tarball));
  const got = await sha256(tarball);
  if (got !== want) throw new Error(`checksum mismatch for ${name}.tar.gz`);
  execFileSync('tar', ['-xzf', tarball, '-C', cache, `${name}/bin/node`]);
  await rm(tarball);
  return bin;
}

export async function buildProbe(outdir = join(here, 'dist', 'probe'), arches = ['arm64', 'amd64']) {
  const out = resolve(outdir);
  const work = join(out, '.work');
  await mkdir(work, { recursive: true });
  const main = join(work, 'probe.cjs');
  await build({
    entryPoints: [join(here, 'src', 'probe', 'sea-entry.ts')],
    outfile: main,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    conditions: ['@vibem/source'],
    // ws loads these native accelerators only when installed.
    external: ['bufferutil', 'utf-8-validate'],
    minifySyntax: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  const blob = join(work, 'probe.blob');
  await writeFile(
    join(work, 'sea.json'),
    JSON.stringify({
      main,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    }),
  );
  execFileSync(process.execPath, ['--experimental-sea-config', join(work, 'sea.json')], { stdio: 'inherit' });
  const postject = join(dirname(fileURLToPath(import.meta.resolve('postject/package.json'))), 'dist', 'cli.js');
  const built = [];
  for (const arch of arches) {
    if (!ARCHES[arch]) throw new Error(`unknown arch ${arch} (arm64, amd64)`);
    const exe = join(work, `vibem-probe-${arch}`);
    await copyFile(
      await nodeBinary(arch, process.env.VIBEM_PROBE_NODE_CACHE || join(tmpdir(), 'vibem-probe-node')),
      exe,
    );
    await chmod(exe, 0o755);
    execFileSync(process.execPath, [postject, exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE], {
      stdio: 'ignore',
    });
    const gz = join(out, `vibem-probe-${arch}.gz`);
    await pipeline(createReadStream(exe), createGzip({ level: 9 }), createWriteStream(gz));
    await rm(exe);
    built.push(gz);
  }
  await rm(work, { recursive: true, force: true });
  return built;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--arch');
  const arches = i >= 0 ? args.splice(i, 2)[1].split(',') : undefined;
  for (const f of await buildProbe(args[0], arches)) console.log(f);
}
