#!/usr/bin/env node
// Writes the build stamp of the master (task 371): `node scripts/build-info.mjs <out.json>`.
// version = the root package.json; commit/dirty from VIBEM_BUILD_COMMIT / VIBEM_BUILD_DIRTY (image builds: there is no
// .git in the Docker context) or else `git`; built_at = VIBEM_BUILD_TIME or now; release = VIBEM_BUILD_RELEASE (1/0)
// or else whether `git` tags the commit `v<version>` (a stable release, node auto-update channel `stable`, VM-438). Never
// fails the build: unknown values are null. `buildInfo()` is also imported by the CLI bundle (packages/cli/build.mjs,
// task VM-533: `vibem --version` prints `<version>+<short sha>`).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};
const env = (k) => (process.env[k] ?? '').trim() || null;

/** The build stamp of this checkout: {version, commit, dirty, built_at, release}. */
export function buildInfo() {
  const commit = env('VIBEM_BUILD_COMMIT') ?? git('rev-parse', 'HEAD');
  const dirtyEnv = env('VIBEM_BUILD_DIRTY');
  const status = dirtyEnv === null && commit ? git('status', '--porcelain', '--untracked-files=no') : null;
  // A nightly (VM-1360) is stamped with its own version (`0.5.1-nightly.20261209`), not package.json's.
  const version =
    env('VIBEM_BUILD_PACKAGE_VERSION') ?? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
  const releaseEnv = env('VIBEM_BUILD_RELEASE');
  const tags = releaseEnv === null && commit ? git('tag', '--points-at', commit) : null;
  const info = {
    version,
    commit: commit && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null,
    dirty: dirtyEnv !== null ? dirtyEnv === '1' || dirtyEnv === 'true' : status === null ? null : status.length > 0,
    built_at: env('VIBEM_BUILD_TIME') ?? new Date().toISOString(),
    release:
      releaseEnv !== null
        ? releaseEnv === '1' || releaseEnv === 'true'
        : tags === null
          ? null
          : tags.split('\n').includes(`v${version}`),
  };
  return info;
}

/** A stamp as the release `version` (VM-1589): commit, dirty and built_at stay. */
export function restamp(info, version) {
  return { ...info, version, release: true };
}

/** `0.4.0+3ecb144f` (`-dirty`), `0.4.0+unknown` (task VM-533; the same rule as `buildIdent` in @vibem/shared). */
export function buildIdent(info = buildInfo()) {
  const sha = info.commit ? info.commit.slice(0, 8) : null;
  return `${info.version}+${sha ? `${sha}${info.dirty ? '-dirty' : ''}` : 'unknown'}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  // `--ident` prints the build identity (deploy scripts and compose-smoke pass it as VIBEM_BUILD_VERSION).
  if (out === '--ident') {
    console.log(buildIdent());
    process.exit(0);
  }
  // `--ident-of <build-info.json>` prints the identity of a written stamp (native-bundle.sh: the image's, VM-671).
  if (out === '--ident-of') {
    const raw = JSON.parse(readFileSync(process.argv[3] ?? '', 'utf8'));
    const commit = typeof raw.commit === 'string' && /^[0-9a-f]{7,40}$/.test(raw.commit) ? raw.commit : null;
    console.log(buildIdent({ version: raw.version, commit, dirty: raw.dirty === true }));
    process.exit(0);
  }
  // `--restamp <build-info.json> <version>` stamps a written stamp as the release <version> (VM-1589: a release is its
  // main build retagged, so native-bundle.sh --release stamps the bundle's copies; version, release = true).
  if (out === '--restamp') {
    const [file, version] = process.argv.slice(3);
    if (!file || !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version ?? '')) {
      console.error('usage: build-info.mjs --restamp <build-info.json> <X.Y.Z[-rc.N]>');
      process.exit(64);
    }
    writeFileSync(file, `${JSON.stringify(restamp(JSON.parse(readFileSync(file, 'utf8')), version), null, 2)}\n`);
    process.exit(0);
  }
  if (!out) {
    console.error('usage: build-info.mjs <out.json> | --ident | --ident-of <build-info.json> | --restamp <file> <v>');
    process.exit(64);
  }
  writeFileSync(out, `${JSON.stringify(buildInfo(), null, 2)}\n`);
}
