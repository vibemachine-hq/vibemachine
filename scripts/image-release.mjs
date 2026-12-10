#!/usr/bin/env node
// Release metadata of the published images (task VM-61, .github/workflows/images.yml): which tags a build pushes to
// ghcr.io/vibemachine-hq/{vibemachine,vibemachine-run} and the build stamp it bakes in.
//   sha-<short>       every published build (8 hex digits, the same short sha as the build identity, VM-533)
//   main + nightly + X.Y.Z-nightly.YYYYMMDD
//                     a push to main = the pre-release (VM-1386: develop reaches main only through the nightly-tested
//                     promotion, VM-1388); stamped with the nightly version of scripts/nightly.mjs (`nightlyVersion`:
//                     the next patch, or the rc's core, and the UTC date), which masters on the prerelease channel offer
//   vX.Y.Z (+latest)  a git tag vX.Y.Z; it must equal `v` + the root package.json version. `latest` only for a
//                     stable version (no pre-release suffix such as -rc.1).
// `node scripts/image-release.mjs` reads the GitHub Actions environment (GITHUB_REF, GITHUB_SHA, GITHUB_EVENT_NAME)
// and appends `key=value` lines to $GITHUB_OUTPUT (stdout without it); `nightly` is the pre-release version (empty
// otherwise: images.yml tags the commit with that version and publishes its pre-release only then). Exit 1 when a tag does not match the
// package version, so a mistyped tag never publishes.
// A release commit is also a main push (VM-1474): the release pipeline pushes main and the tag vX.Y.Z of one commit.
// `--release-tags-from <remote>` looks the tag v<package version> up there (`git ls-remote`); when a main push's commit
// carries it, that run publishes nothing (`skip=true`, `push=false`): the tag's run publishes the commit's images, and
// the two never write the same `sha-<short>`. images.yml also serialises both runs (one concurrency group per commit),
// so a main run that started before the tag was pushed finishes before the tag run moves `sha-<short>` to the release.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIdent } from './build-info.mjs';
import { NIGHTLY_TAG, nightlyVersion } from './nightly.mjs';

/** The branch whose pushes are the pre-release (VM-1386). */
export const PRERELEASE_BRANCH = 'main';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The commit a tag points to in `git ls-remote` output (an annotated tag's peeled `^{}` line wins), or ''.
 * @param {string} out
 * @param {string} tag
 */
export function tagCommit(out, tag) {
  let plain = '';
  for (const line of out.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (ref === `refs/tags/${tag}^{}`) return sha;
    if (ref === `refs/tags/${tag}`) plain = sha;
  }
  return plain;
}

/**
 * Tags and build stamp of one image build.
 * @param {{ref: string, sha: string, version: string, event?: string, now?: Date, releaseTagCommit?: string}} input
 *   `releaseTagCommit`: the commit of the tag v<version> ('' when it does not exist or was not looked up)
 * @returns {{commit: string, short: string, tags: string[], push: boolean, release: boolean, version: string,
 *   ident: string, built_at: string, nightly: string, skip: boolean}} `version`: the stamped version (a pre-release's
 *   nightly version); `nightly`: the pre-release version, '' for anything else; `skip`: a main push of a release
 *   commit, built and published by its tag's run only (VM-1474)
 */
export function imageRelease({ ref, sha, version, event = 'push', now = new Date(), releaseTagCommit = '' }) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`not a full commit sha: ${sha}`);
  const short = sha.slice(0, 8);
  const tags = [`sha-${short}`];
  let release = false;
  let push = false;
  let stamped = version;
  let nightly = '';
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (tag !== `v${version}`) {
      throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
    }
    if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`tag ${tag} is not vX.Y.Z`);
    release = true;
    push = event === 'push' || event === 'workflow_dispatch';
    tags.push(tag);
    if (!tag.includes('-')) tags.push('latest');
  } else if (ref === `refs/heads/${PRERELEASE_BRANCH}` && releaseTagCommit === sha) {
    // The release commit: v<version>'s run publishes it (VM-1474).
    const ident = buildIdent({ version, commit: sha, dirty: false });
    return {
      commit: sha,
      short,
      tags: [],
      push: false,
      release: false,
      version,
      ident,
      built_at: now.toISOString(),
      nightly: '',
      skip: true,
    };
  } else if (ref === `refs/heads/${PRERELEASE_BRANCH}`) {
    push = event === 'push' || event === 'workflow_dispatch';
    nightly = nightlyVersion(version, now, { released: !!releaseTagCommit });
    stamped = nightly;
    tags.push(PRERELEASE_BRANCH, NIGHTLY_TAG, nightly);
  }
  // Pull requests and other branches build and smoke-test only.
  const ident = buildIdent({ version: stamped, commit: sha, dirty: false });
  return {
    commit: sha,
    short,
    tags,
    push,
    release,
    version: stamped,
    ident,
    built_at: now.toISOString(),
    nightly,
    skip: false,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let out;
  try {
    const at = process.argv.indexOf('--release-tags-from');
    let releaseTagCommit = '';
    if (at > 0) {
      const remote = process.argv[at + 1];
      if (!remote) throw new Error('--release-tags-from needs a remote');
      const tag = `v${version}`;
      const listed = execFileSync('git', ['ls-remote', '--tags', remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
        encoding: 'utf8',
      });
      releaseTagCommit = tagCommit(listed, tag);
    }
    out = imageRelease({
      ref: process.env.GITHUB_REF ?? '',
      sha: process.env.GITHUB_SHA ?? '',
      version,
      event: process.env.GITHUB_EVENT_NAME ?? 'push',
      releaseTagCommit,
    });
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
