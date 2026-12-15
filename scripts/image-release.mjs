#!/usr/bin/env node
// Release metadata of the published images (task VM-61, .github/workflows/images.yml): which tags a build pushes to
// ghcr.io/vibemachine-hq/{vibemachine,vibemachine-run} and the build stamp it bakes in.
//   sha-<short>       every published build (8 hex digits, the same short sha as the build identity, VM-533)
//   main + nightly + X.Y.Z-nightly.YYYYMMDD[.N]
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
// Nightly tags are immutable (VM-1588, release flow of 2026-12-10): the same option looks the day's nightly tags
// X.Y.Z-nightly.YYYYMMDD and X.Y.Z-nightly.YYYYMMDD.N up too. The first main push of a day gets the plain one; a later
// main push that day gets the next free `.N` (N = 1, 2, …; VM-1949) with its own image tags, git tag and pre-release,
// and a `notice` names the taken tag. A commit that has one of the day's tags already (a re-run) publishes that one.
// `--claim` (with `--release-tags-from`, VM-1964) claims the pre-release's git tag on that remote before anything is
// built: a plain `git push <sha>:refs/tags/<nightly>` creates it only when it does not exist, so of two main pushes
// that looked the day's tags up at the same time exactly one gets a `.N`; the other one finds it taken on its next
// look-up and takes the next free one (at most CLAIM_ATTEMPTS times). A tag already on this commit (a re-run) is
// kept, nothing is pushed. Without `--claim` (forks, local checks) nothing is pushed.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIdent } from './build-info.mjs';
import { NIGHTLY_TAG, NIGHTLY_VERSION, nightlyVersion, sameDayNightly } from './nightly.mjs';

/** The git tags `git ls-remote` lists for `tag` (an annotated tag's peeled line included). */
const lsRemoteRefs = (tag) => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`];
/** The ls-remote patterns of a day's nightly tags: `day` and `day.N` (VM-1949). */
const dayRefs = (day) => [`refs/tags/${day}`, `refs/tags/${day}.*`];

/** How often a main push looks the day's tags up again after another commit claimed its tag first (VM-1964). */
export const CLAIM_ATTEMPTS = 5;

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
 * Every tag in `git ls-remote` output with its commit (an annotated tag's peeled `^{}` line wins).
 * @param {string} out
 * @returns {Record<string, string>}
 */
export function tagCommits(out) {
  /** @type {Record<string, string>} */
  const tags = {};
  const peeled = new Set();
  for (const line of out.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!sha || !ref?.startsWith('refs/tags/')) continue;
    const name = ref.slice('refs/tags/'.length);
    if (name.endsWith('^{}')) {
      tags[name.slice(0, -3)] = sha;
      peeled.add(name.slice(0, -3));
    } else if (!peeled.has(name)) tags[name] = sha;
  }
  return tags;
}

/**
 * The pre-release tag of a main build of `sha` on the day whose first nightly is `day` (VM-1949): the day's tag
 * already on `sha` (a re-run), else `day` when the day has none yet, else `day.N` with N one above the highest taken.
 * @param {string} day `X.Y.Z-nightly.YYYYMMDD` @param {Record<string, string>} dayTags tag → commit (other tags ignored)
 * @param {string} sha
 */
export function sameDayTag(day, dayTags, sha) {
  let top = -1;
  let own = null;
  for (const [tag, commit] of Object.entries(dayTags)) {
    if (!NIGHTLY_VERSION.test(tag)) continue;
    const n = tag === day ? 0 : tag.startsWith(`${day}.`) ? Number(tag.slice(day.length + 1)) : -1;
    if (n < 0) continue;
    if (commit === sha && (own === null || n < own)) own = n;
    top = Math.max(top, n);
  }
  return sameDayNightly(day, own ?? top + 1);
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
 *   dayTags?: Record<string, string>}} input
 *   `releaseTagCommit`: the commit of the tag v<version> ('' when it does not exist or was not looked up);
 *   `dayTags`: the git tags of this build's nightly day ({@link nightlyVersion} of `now`, and its `.N` tags) with
 *   their commits ({} when there are none or they were not looked up)
 * @returns {{commit: string, short: string, tags: string[], push: boolean, release: boolean, version: string,
 *   ident: string, built_at: string, nightly: string, retag: boolean, source: string, notice: string}} `version`:
 *   the stamped version (a pre-release's nightly version, `.N` for a later one of the day, VM-1949); `nightly`: the
 *   pre-release to publish, '' for anything else; `retag`: a release tag, published by copying
 *   `source` (the commit's main build `sha-<short>`) to `tags` without a build (VM-1589); `notice`: why a main push
 *   publishes a `.N` pre-release ('' otherwise)
 */
export function imageRelease({
  ref,
  sha,
  version,
  event = 'push',
  now = new Date(),
  releaseTagCommit = '',
  dayTags = {},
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
    // Nightly tags are immutable (VM-1588): a later main push of the day gets the next `.N` (VM-1949).
    nightly = sameDayTag(day, dayTags, sha);
    stamped = nightly;
    tags.push(PRERELEASE_BRANCH, NIGHTLY_TAG, nightly);
    if (nightly !== day) {
      const taken = Object.entries(dayTags)
        .filter(([t, c]) => c !== sha && (t === day || t.startsWith(`${day}.`)))
        .map(([t, c]) => `${t} on ${c.slice(0, 8)}`)
        .sort();
      if (taken.length) notice = `${short} is a later pre-release of the day: ${nightly} (taken: ${taken.join(', ')})`;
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

/**
 * The release metadata of a main push whose pre-release tag is claimed before the images are built (VM-1964):
 * look the day's tags up, compute {@link imageRelease}, and create the nightly tag on `sha` unless it is there
 * already (a re-run). When the create fails the tags are looked up again: the tag now on another commit = a
 * concurrent main push won it, so the next free `.N` is tried (at most `attempts` times); on `sha` = done; still
 * missing = the push itself failed (rights, network), which is rethrown.
 * @param {Parameters<typeof imageRelease>[0]} input without `dayTags`
 * @param {{lookUpDayTags: () => Record<string, string>, createTag: (tag: string, sha: string) => void,
 *   attempts?: number}} io `createTag` throws when the tag could not be created
 */
export function claimRelease(input, { lookUpDayTags, createTag, attempts = CLAIM_ATTEMPTS }) {
  let dayTags = lookUpDayTags();
  for (let attempt = 1; ; attempt++) {
    const out = imageRelease({ ...input, dayTags });
    if (!out.nightly || !out.push || dayTags[out.nightly] === input.sha) return out;
    try {
      createTag(out.nightly, input.sha);
      return out;
    } catch (err) {
      dayTags = lookUpDayTags();
      const holder = dayTags[out.nightly];
      if (holder === input.sha) return out;
      if (!holder) throw err;
      if (attempt >= attempts) {
        throw new Error(`could not claim a nightly tag after ${attempts} attempts: ${out.nightly} is on ${holder}`, {
          cause: err,
        });
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let out;
  try {
    const at = process.argv.indexOf('--release-tags-from');
    const now = new Date();
    let releaseTagCommit = '';
    const input = {
      ref: process.env.GITHUB_REF ?? '',
      sha: process.env.GITHUB_SHA ?? '',
      version,
      event: process.env.GITHUB_EVENT_NAME ?? 'push',
      now,
      releaseTagCommit,
    };
    const remote = at > 0 ? process.argv[at + 1] : '';
    if (at > 0) {
      if (!remote) throw new Error('--release-tags-from needs a remote');
      const lookUp = (tag) =>
        tagCommit(
          execFileSync('git', ['ls-remote', '--tags', remote, ...lsRemoteRefs(tag)], { encoding: 'utf8' }),
          tag,
        );
      releaseTagCommit = lookUp(`v${version}`);
      input.releaseTagCommit = releaseTagCommit;
    }
    const day = mainNightly(version, now, releaseTagCommit, input.sha);
    const lookUpDayTags = () =>
      tagCommits(execFileSync('git', ['ls-remote', '--tags', remote, ...dayRefs(day)], { encoding: 'utf8' }));
    if (process.argv.includes('--claim')) {
      if (!remote) throw new Error('--claim needs --release-tags-from <remote>');
      out = claimRelease(input, {
        lookUpDayTags,
        createTag: (tag, sha) => {
          // Never forced: the push fails when the tag exists on the remote already.
          execFileSync('git', ['push', '-q', remote, `${sha}:refs/tags/${tag}`], { stdio: ['ignore', 'pipe', 'pipe'] });
          console.error(`claimed ${tag} on ${sha.slice(0, 8)} in ${remote}`);
        },
      });
    } else {
      out = imageRelease({ ...input, dayTags: remote ? lookUpDayTags() : {} });
    }
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
  if (out.notice) console.log(`::notice::${out.notice}`);
  const lines = Object.entries(out).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(' ') : String(v)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}
