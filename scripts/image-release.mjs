#!/usr/bin/env node
// Release metadata of the published images (task VM-61, .github/workflows/images.yml): which tags a build pushes to
// ghcr.io/vibemachine-hq/{vibemachine,vibemachine-run} and the build stamp it bakes in.
//   sha-<short>       every published build (8 hex digits, the same short sha as the build identity, VM-533)
//   main + nightly + X.Y.Z-nightly.YYYYMMDD
//                     a push to main = the pre-release (VM-1386: develop reaches main only through the nightly-tested
//                     promotion, VM-1388); stamped with the nightly version of scripts/nightly.mjs (`nightlyVersion`:
//                     the next patch, or the rc's core, and the UTC date), which masters on the prerelease channel offer
//   vX.Y.Z (+latest)  a git tag vX.Y.Z; it must equal `v` + the root package.json version. `latest` only for a
//                     stable version (no pre-release suffix such as -rc.1). Nothing is built (VM-1589, release flow
//                     of 2026-12-10: a release is a tag on the tested main commit): `retag=true` and `source` =
//                     `sha-<short>`, the main build that scripts/image-retag.mjs copies to these tags.
// `node scripts/image-release.mjs` reads the GitHub Actions environment (GITHUB_REF, GITHUB_SHA, GITHUB_EVENT_NAME)
// and appends `key=value` lines to $GITHUB_OUTPUT (stdout without it); `nightly` is the pre-release version (empty
// otherwise: images.yml tags the commit with that version and publishes its pre-release only then). Exit 1 when a tag does not match the
// package version, so a mistyped tag never publishes.
// `--release-tags-from <remote>` looks the tag v<package version> up there (`git ls-remote`): on another commit it
// means develop's version bump has not reached main yet, so the nightly is the next patch (VM-1479).
// Nightly tags are immutable (VM-1588, release flow of 2026-12-10): the same option looks the day's nightly tag
// X.Y.Z-nightly.YYYYMMDD up too; when it is on another commit (a second main push that day) the build publishes
// `sha-<short>`, `main` and `nightly` only, with `nightly` empty: no dated image tag, no git tag, no pre-release, and a
// `notice` says so. The same commit (a re-run) publishes as usual.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIdent } from './build-info.mjs';
import { NIGHTLY_TAG, nightlyVersion } from './nightly.mjs';

/** The git tags `git ls-remote` lists for `tag` (an annotated tag's peeled line included). */
const lsRemoteRefs = (tag) => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`];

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
 * The nightly version of a main build of `sha`: the tag v<version> on an older commit means develop's bump has not
 * reached main yet, so the next patch (VM-1479); on `sha` itself (a re-run of a released commit's main build) the
 * version as it is.
 * @param {string} version @param {Date} now @param {string} releaseTagCommit @param {string} sha
 */
export function mainNightly(version, now, releaseTagCommit, sha) {
  return nightlyVersion(version, now, { released: !!releaseTagCommit && releaseTagCommit !== sha });
}

/**
 * Tags and build stamp of one image build, or the retag of a release.
 * @param {{ref: string, sha: string, version: string, event?: string, now?: Date, releaseTagCommit?: string,
 *   nightlyTagCommit?: string}} input
 *   `releaseTagCommit`: the commit of the tag v<version> ('' when it does not exist or was not looked up);
 *   `nightlyTagCommit`: the commit of the git tag of this build's nightly version ({@link nightlyVersion} of `now`;
 *   '' when it does not exist or was not looked up)
 * @returns {{commit: string, short: string, tags: string[], push: boolean, release: boolean, version: string,
 *   ident: string, built_at: string, nightly: string, retag: boolean, source: string, notice: string}} `version`:
 *   the stamped version (a pre-release's nightly version); `nightly`: the pre-release to publish, '' for anything else
 *   (also when that day's nightly tag is on another commit, VM-1588); `retag`: a release tag, published by copying
 *   `source` (the commit's main build `sha-<short>`) to `tags` without a build (VM-1589); `notice`: why a main push
 *   publishes no pre-release ('' otherwise)
 */
export function imageRelease({
  ref,
  sha,
  version,
  event = 'push',
  now = new Date(),
  releaseTagCommit = '',
  nightlyTagCommit = '',
}) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`not a full commit sha: ${sha}`);
  const short = sha.slice(0, 8);
  const tags = [`sha-${short}`];
  let release = false;
  let push = false;
  let stamped = version;
  let nightly = '';
  let notice = '';
  let retag = false;
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (tag !== `v${version}`) {
      throw new Error(`tag ${tag} does not match package.json version ${version} (expected v${version})`);
    }
    if (!/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error(`tag ${tag} is not vX.Y.Z`);
    release = true;
    retag = true;
    push = event === 'push' || event === 'workflow_dispatch';
    // The release is the commit's main build `sha-<short>` (the source) under the version's tags.
    tags.splice(0, tags.length, tag, ...(tag.includes('-') ? [] : ['latest']));
  } else if (ref === `refs/heads/${PRERELEASE_BRANCH}`) {
    push = event === 'push' || event === 'workflow_dispatch';
    const day = mainNightly(version, now, releaseTagCommit, sha);
    stamped = day;
    tags.push(PRERELEASE_BRANCH, NIGHTLY_TAG);
    if (nightlyTagCommit && nightlyTagCommit !== sha) {
      // Nightly tags are immutable (VM-1588): today's pre-release stays on the commit it was cut from.
      notice = `${day} is already tagged on ${nightlyTagCommit.slice(0, 8)}: ${short} is published as sha-${short}, main and nightly, without a pre-release`;
    } else {
      nightly = day;
      tags.push(nightly);
    }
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
    retag,
    source: retag ? `sha-${short}` : '',
    notice,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let out;
  try {
    const at = process.argv.indexOf('--release-tags-from');
    const now = new Date();
    let releaseTagCommit = '';
    let nightlyTagCommit = '';
    if (at > 0) {
      const remote = process.argv[at + 1];
      if (!remote) throw new Error('--release-tags-from needs a remote');
      const lookUp = (tag) =>
        tagCommit(
          execFileSync('git', ['ls-remote', '--tags', remote, ...lsRemoteRefs(tag)], { encoding: 'utf8' }),
          tag,
        );
      releaseTagCommit = lookUp(`v${version}`);
      nightlyTagCommit = lookUp(mainNightly(version, now, releaseTagCommit, process.env.GITHUB_SHA ?? ''));
    }
    out = imageRelease({
      ref: process.env.GITHUB_REF ?? '',
      sha: process.env.GITHUB_SHA ?? '',
      version,
      event: process.env.GITHUB_EVENT_NAME ?? 'push',
      now,
      releaseTagCommit,
      nightlyTagCommit,
    });
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
  if (out.notice) console.log(`::notice::${out.notice}`);
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
