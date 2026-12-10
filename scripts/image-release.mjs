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
// otherwise: images.yml moves the git tags `nightly` and that version only then). Exit 1 when a tag does not match the
// package version, so a mistyped tag never publishes.
// A main push whose commit already carries the release tag v<package version> publishes nothing (`skip`, VM-1474): the
// release pipeline tags a main commit, and when the main push and the tag push of one commit run together the tag's
// run owns that commit's images (`sha-<short>` included); images.yml also runs both in one concurrency group.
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
 * Tags and build stamp of one image build.
 * @param {{ref: string, sha: string, version: string, event?: string, now?: Date, tagsAtCommit?: string[]}} input
 *   `tagsAtCommit`: the git tags pointing at `sha` (only read for a main push)
 * @returns {{commit: string, short: string, tags: string[], push: boolean, release: boolean, version: string,
 *   ident: string, built_at: string, nightly: string, skip: string}} `version`: the stamped version (a pre-release's
 *   nightly version); `nightly`: the pre-release version, '' for anything else; `skip`: why nothing is built ('' =
 *   build)
 */
export function imageRelease({ ref, sha, version, event = 'push', now = new Date(), tagsAtCommit = [] }) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`not a full commit sha: ${sha}`);
  const short = sha.slice(0, 8);
  const tags = [`sha-${short}`];
  let release = false;
  let push = false;
  let stamped = version;
  let nightly = '';
  let skip = '';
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
  } else if (ref === `refs/heads/${PRERELEASE_BRANCH}`) {
    push = event === 'push' || event === 'workflow_dispatch';
    nightly = nightlyVersion(version, now);
    stamped = nightly;
    tags.push(PRERELEASE_BRANCH, NIGHTLY_TAG, nightly);
    if (tagsAtCommit.includes(`v${version}`)) {
      // The release tag's run publishes this commit (VM-1474): no second build racing it for sha-<short>.
      skip = `commit ${short} is the release v${version}: its tag's run publishes the images`;
      push = false;
      nightly = '';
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
    skip,
  };
}

/**
 * Tag names pointing at `sha` in `git ls-remote --tags` output (annotated tags through their peeled `^{}` line).
 * @param {string} lsRemote
 * @param {string} sha
 * @returns {string[]}
 */
export function tagsAt(lsRemote, sha) {
  const out = new Set();
  for (const line of lsRemote.split('\n')) {
    const m = /^([0-9a-f]{40})\s+refs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
    if (m && m[1] === sha) out.add(m[2]);
  }
  return [...out].sort();
}

/** The remote's tags at `sha` (main pushes only); a failed lookup warns and builds (the concurrency group still
 * serialises the runs). `VIBEM_IMAGE_RELEASE_LS_REMOTE` replaces the `git ls-remote --tags origin` output (tests). */
function remoteTagsAt(sha) {
  try {
    const text =
      process.env.VIBEM_IMAGE_RELEASE_LS_REMOTE ??
      execFileSync('git', ['ls-remote', '--tags', 'origin'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
    return tagsAt(text, sha);
  } catch (err) {
    console.error(`::warning::cannot list the remote's tags (${err.message.split('\n')[0]}); building anyway`);
    return [];
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let out;
  try {
    const ref = process.env.GITHUB_REF ?? '';
    const sha = process.env.GITHUB_SHA ?? '';
    out = imageRelease({
      ref,
      sha,
      version,
      event: process.env.GITHUB_EVENT_NAME ?? 'push',
      tagsAtCommit: ref === `refs/heads/${PRERELEASE_BRANCH}` ? remoteTagsAt(sha) : [],
    });
    if (out.skip) console.error(`::notice::${out.skip}`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
