#!/usr/bin/env node
// Writes the build stamp of the master (task 371): `node scripts/build-info.mjs <out.json>`.
// version = the root package.json; commit/dirty from VIBEM_BUILD_COMMIT / VIBEM_BUILD_DIRTY (image builds: there is no
// .git in the Docker context) or else `git`; built_at = VIBEM_BUILD_TIME or now; release = VIBEM_BUILD_RELEASE (1/0)
// or else whether `git` tags the commit `v<version>` (a stable release, node auto-update channel `stable`, VM-438). Never
// fails the build: unknown values are null.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = process.argv[2];
if (!out) {
  console.error('usage: build-info.mjs <out.json>');
  process.exit(64);
}
const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};
const env = (k) => (process.env[k] ?? '').trim() || null;
const commit = env('VIBEM_BUILD_COMMIT') ?? git('rev-parse', 'HEAD');
const dirtyEnv = env('VIBEM_BUILD_DIRTY');
const status = dirtyEnv === null && commit ? git('status', '--porcelain', '--untracked-files=no') : null;
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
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
writeFileSync(out, `${JSON.stringify(info, null, 2)}\n`);
