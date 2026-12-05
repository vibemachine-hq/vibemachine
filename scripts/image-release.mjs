#!/usr/bin/env node
// Release metadata of the published images (task VM-61, .github/workflows/images.yml): which tags a build pushes to
// ghcr.io/vibemachine-hq/{vibemachine,vibemachine-run} and the build stamp it bakes in.
//   sha-<short>       every published build (8 hex digits, the same short sha as the build identity, VM-533)
//   main              a push to the default branch
//   vX.Y.Z (+latest)  a git tag vX.Y.Z; it must equal `v` + the root package.json version. `latest` only for a
//                     stable version (no pre-release suffix such as -rc.1).
// `node scripts/image-release.mjs` reads the GitHub Actions environment (GITHUB_REF, GITHUB_SHA, GITHUB_EVENT_NAME,
// DEFAULT_BRANCH) and appends `key=value` lines to $GITHUB_OUTPUT (stdout without it). Exit 1 when a tag does not
// match the package version, so a mistyped tag never publishes.
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIdent } from './build-info.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Tags and build stamp of one image build.
 * @param {{ref: string, sha: string, version: string, event?: string, defaultBranch?: string, now?: Date}} input
 * @returns {{commit: string, short: string, tags: string[], push: boolean, release: boolean, version: string,
 *   ident: string, built_at: string}}
 */
export function imageRelease({ ref, sha, version, event = 'push', defaultBranch = 'main', now = new Date() }) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`not a full commit sha: ${sha}`);
  const short = sha.slice(0, 8);
  const tags = [];
  let release = false;
  let push = false;
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (tag !== `v${version}`) {
      throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
    }
    if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`tag ${tag} is not vX.Y.Z`);
    release = true;
    push = event === 'push' || event === 'workflow_dispatch';
    tags.push(`sha-${short}`, tag);
    if (!tag.includes('-')) tags.push('latest');
  } else if (ref === `refs/heads/${defaultBranch}`) {
    push = event === 'push' || event === 'workflow_dispatch';
    tags.push(`sha-${short}`, defaultBranch);
  } else {
    // Pull requests and other branches build and smoke-test only.
    tags.push(`sha-${short}`);
  }
  const ident = buildIdent({ version, commit: sha, dirty: false });
  return { commit: sha, short, tags, push, release, version, ident, built_at: now.toISOString() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let out;
  try {
    out = imageRelease({
      ref: process.env.GITHUB_REF ?? '',
      sha: process.env.GITHUB_SHA ?? '',
      version,
      event: process.env.GITHUB_EVENT_NAME ?? 'push',
      defaultBranch: process.env.DEFAULT_BRANCH || 'main',
    });
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
