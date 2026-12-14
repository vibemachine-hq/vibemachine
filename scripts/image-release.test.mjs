// scripts/image-release.mjs (VM-61, VM-1386): GHCR tags and build stamp per git ref.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_ATTEMPTS, claimRelease, imageRelease, sameDayTag, tagCommit, tagCommits } from './image-release.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), 'image-release.mjs');
const now = new Date('2026-12-05T12:00:00Z');

/**
 * The script's environment: the test's own without the CI's `GITHUB_*` values, plus `extra` (VM-1812: a scheduled
 * Nightly's inherited `GITHUB_EVENT_NAME=schedule` turned `push` off and the test red).
 */
const scriptEnv = (extra) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GITHUB_'))),
  ...extra,
});

/** A throwaway bare remote and a clone with `n` empty commits on main (VM-1964). */
function fixtureRepos(n) {
  const dir = mkdtempSync(join(tmpdir(), 'image-release-claim-'));
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env }).trim();
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  const shas = [];
  for (let i = 0; i < n; i++) {
    git(work, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    shas.push(git(work, 'rev-parse', 'HEAD'));
  }
  git(work, 'push', '-q', remote, 'main');
  const remoteTags = () => tagCommits(git(remote, 'ls-remote', '--tags', remote));
  return { dir, remote, work, shas, git, remoteTags, done: () => rmSync(dir, { recursive: true, force: true }) };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('image release metadata (VM-61)', () => {
  it('a main push is the pre-release (VM-1386): main, nightly and the nightly version, stamped with it', () => {
    const r = imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.5.1', now });
    expect(r).toEqual({
      commit: SHA,
      short: '01234567',
      tags: ['sha-01234567', 'main', 'nightly', '0.5.1-nightly.20261205'],
      push: true,
      release: false,
      version: '0.5.1-nightly.20261205',
      ident: '0.5.1-nightly.20261205+01234567',
      built_at: '2026-12-05T12:00:00.000Z',
      nightly: '0.5.1-nightly.20261205',
      retag: false,
      source: '',
      notice: '',
    });
    // During an rc phase: the rc's core.
    expect(imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.6.0-rc.1', now }).nightly).toBe(
      '0.6.0-nightly.20261205',
    );
    expect(imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.5.0', event: 'workflow_dispatch' }).push).toBe(
      true,
    );
  });

  it('the tag v<version> on an older commit makes the nightly the next patch; on this commit the version (VM-1479)', () => {
    const later = imageRelease({
      ref: 'refs/heads/main',
      sha: SHA,
      version: '0.5.0',
      now,
      releaseTagCommit: 'f'.repeat(40),
    });
    expect(later).toMatchObject({ push: true, retag: false, nightly: '0.5.1-nightly.20261205' });
    // A re-run of the released commit's main build: published as usual, its own version (no VM-1474 skip any more).
    const same = imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.5.0', now, releaseTagCommit: SHA });
    expect(same).toMatchObject({ push: true, retag: false, nightly: '0.5.0-nightly.20261205' });
    expect(same.tags).toEqual(['sha-01234567', 'main', 'nightly', '0.5.0-nightly.20261205']);
  });

  it('a later main push of the day gets X.Y.Z-nightly.YYYYMMDD.N; existing tags never move (VM-1588, VM-1949)', () => {
    const day = '0.5.1-nightly.20261205';
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(40));
    const second = imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.5.1', now, dayTags: { [day]: a } });
    expect(second).toMatchObject({
      tags: ['sha-01234567', 'main', 'nightly', `${day}.1`],
      push: true,
      retag: false,
      nightly: `${day}.1`,
      version: `${day}.1`,
      ident: `${day}.1+01234567`,
    });
    expect(second.notice).toBe(`01234567 is a later pre-release of the day: ${day}.1 (taken: ${day} on aaaaaaaa)`);
    // The third: one above the highest taken.
    const third = imageRelease({
      ref: 'refs/heads/main',
      sha: SHA,
      version: '0.5.1',
      now,
      dayTags: { [day]: a, [`${day}.1`]: b },
    });
    expect(third.nightly).toBe(`${day}.2`);
    expect(third.tags).toEqual(['sha-01234567', 'main', 'nightly', `${day}.2`]);
    // A re-run of a commit that owns one of the day's tags publishes that tag again, without a notice for the first.
    const again = imageRelease({ ref: 'refs/heads/main', sha: SHA, version: '0.5.1', now, dayTags: { [day]: SHA } });
    expect(again).toMatchObject({ nightly: day, notice: '' });
    expect(sameDayTag(day, { [day]: a, [`${day}.1`]: SHA, [`${day}.2`]: c }, SHA)).toBe(`${day}.1`);
    // Gaps and other days' or malformed tags: one above the highest of this day.
    expect(sameDayTag(day, { [day]: a, [`${day}.9`]: b }, SHA)).toBe(`${day}.10`);
    expect(sameDayTag(day, { [`${day}.1.2`]: a, [`${day}x`]: b, '0.5.1-nightly.20261204': c }, SHA)).toBe(day);
    expect(sameDayTag(day, {}, SHA)).toBe(day);
  });

  it('tagCommit reads git ls-remote output, the peeled commit of an annotated tag first', () => {
    const annotated = `f53cfcea4c615d1c2bbf14e32ef29760afee5e12\trefs/tags/v0.5.0\n${SHA}\trefs/tags/v0.5.0^{}\n`;
    expect(tagCommit(annotated, 'v0.5.0')).toBe(SHA);
    expect(tagCommit(`${SHA}\trefs/tags/v0.5.0\n`, 'v0.5.0')).toBe(SHA);
    expect(tagCommit(`${SHA}\trefs/tags/v0.5.0-rc.1\n`, 'v0.5.0')).toBe('');
    expect(tagCommit('', 'v0.5.0')).toBe('');
    expect(tagCommits(`${annotated}${'e'.repeat(40)}\trefs/tags/0.5.1-nightly.20261205.1\n`)).toEqual({
      'v0.5.0': SHA,
      '0.5.1-nightly.20261205.1': 'e'.repeat(40),
    });
  });

  it('--release-tags-from looks the version tag up in a remote (VM-1474)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-release-remote-'));
    try {
      const version = JSON.parse(readFileSync(resolve(dirname(SCRIPT), '..', 'package.json'), 'utf8')).version;
      const git = (...args) =>
        execFileSync('git', ['-C', dir, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@example.com',
          },
        }).trim();
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'one');
      const first = git('rev-parse', 'HEAD');
      git('commit', '-q', '--allow-empty', '-m', 'two');
      const second = git('rev-parse', 'HEAD');
      const run = (sha) => {
        const env = scriptEnv({ GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_OUTPUT: '' });
        return execFileSync('node', [SCRIPT, '--release-tags-from', dir], { env, encoding: 'utf8' });
      };
      const core = version.replace(/-.*$/, '');
      expect(run(second)).toMatch(new RegExp(`^nightly=${core}-nightly\\.\\d{8}$`, 'm')); // no tag yet
      git('tag', '-a', '-m', 'release', `v${version}`, second);
      // The released commit itself keeps its version; an older one (develop's bump not on main) the next patch.
      expect(run(second)).toMatch(new RegExp(`^nightly=${core}-nightly\\.\\d{8}$`, 'm'));
      if (!version.includes('-')) expect(run(first)).not.toMatch(new RegExp(`^nightly=${core}-nightly`, 'm'));
      // Today's nightly tag on another commit (VM-1588, VM-1949): the next .N; on this commit (a re-run): as usual.
      const day = /^nightly=(.+)$/m.exec(run(first))?.[1];
      expect(day).toMatch(/-nightly\.\d{8}$/);
      git('tag', day, second);
      const taken = run(first);
      expect(taken).toContain(`nightly=${day}.1\n`);
      expect(taken).toContain(`::notice::${first.slice(0, 8)} is a later pre-release of the day: ${day}.1`);
      git('tag', '-a', '-m', 'n', `${day}.1`, second);
      expect(run(first)).toContain(`nightly=${day}.2\n`);
      git('tag', `${day}.2`, first);
      expect(run(first)).toContain(`nightly=${day}.2\n`);
      git('tag', '-f', day, first);
      expect(run(first)).toContain(`nightly=${day}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('develop pushes and other branches publish nothing (develop is tested by the nightly gate)', () => {
    expect(imageRelease({ ref: 'refs/heads/develop', sha: SHA, version: '0.5.0', now })).toMatchObject({
      tags: ['sha-01234567'],
      push: false,
      nightly: '',
      version: '0.5.0',
    });
  });

  it('a stable tag retags the main build sha-<short> as vX.Y.Z and latest, nothing built (VM-1589)', () => {
    const r = imageRelease({ ref: 'refs/tags/v0.4.0', sha: SHA, version: '0.4.0', now });
    expect(r.tags).toEqual(['v0.4.0', 'latest']);
    expect(r.retag).toBe(true);
    expect(r.source).toBe('sha-01234567');
    expect(r.release).toBe(true);
    expect(r.push).toBe(true);
    expect(r.nightly).toBe('');
    expect(r.version).toBe('0.4.0');
  });

  it('a pre-release tag never moves latest', () => {
    const r = imageRelease({ ref: 'refs/tags/v1.0.0-rc.1', sha: SHA, version: '1.0.0-rc.1', now });
    expect(r.tags).toEqual(['v1.0.0-rc.1']);
    expect(r.source).toBe('sha-01234567');
  });

  it('refuses a tag that is not the package version', () => {
    expect(() => imageRelease({ ref: 'refs/tags/v0.5.0', sha: SHA, version: '0.4.0' })).toThrow(/expected v0.4.0/);
    expect(() => imageRelease({ ref: 'refs/tags/release-1', sha: SHA, version: '0.4.0' })).toThrow(/does not match/);
  });

  it('pull requests and other branches build without pushing', () => {
    expect(imageRelease({ ref: 'refs/pull/7/merge', sha: SHA, version: '0.4.0', event: 'pull_request' })).toMatchObject(
      { tags: ['sha-01234567'], push: false, release: false },
    );
    expect(imageRelease({ ref: 'refs/heads/feature', sha: SHA, version: '0.4.0' }).push).toBe(false);
  });

  it('refuses a short or missing sha', () => {
    expect(() => imageRelease({ ref: 'refs/heads/main', sha: 'abc', version: '0.4.0' })).toThrow(/full commit sha/);
  });

  // The CI running this test is a push, a dispatch or a scheduled Nightly (VM-1812): its own event never leaks in.
  it.each(['schedule', 'push', 'workflow_dispatch'])(
    'writes GITHUB_OUTPUT lines and fails on a mismatched tag (CI event %s)',
    (ambient) => {
      vi.stubEnv('GITHUB_EVENT_NAME', ambient);
      vi.stubEnv('GITHUB_REF', 'refs/heads/develop');
      const dir = mkdtempSync(join(tmpdir(), 'image-release-'));
      try {
        const out = join(dir, 'out');
        const version = JSON.parse(readFileSync(resolve(dirname(SCRIPT), '..', 'package.json'), 'utf8')).version;
        const env = scriptEnv({ GITHUB_REF: 'refs/heads/main', GITHUB_SHA: SHA, GITHUB_OUTPUT: out });
        execFileSync('node', [SCRIPT], { env, encoding: 'utf8' });
        const text = readFileSync(out, 'utf8');
        expect(text).toMatch(/^tags=sha-01234567 main nightly \d+\.\d+\.\d+-nightly\.\d{8}$/m);
        expect(text).toContain('push=true\n');
        expect(text).toMatch(/^ident=\d+\.\d+\.\d+-nightly\.\d{8}\+01234567$/m);
        expect(text).toMatch(/^nightly=\d+\.\d+\.\d+-nightly\.\d{8}$/m);
        expect(version).toMatch(/^\d+\.\d+\.\d+/);
        expect(() =>
          execFileSync('node', [SCRIPT], { env: { ...env, GITHUB_REF: 'refs/tags/v999.0.0' }, stdio: 'pipe' }),
        ).toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('a scheduled run of the script itself builds main without pushing (VM-1812)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-release-'));
    try {
      const out = join(dir, 'out');
      const env = scriptEnv({
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: SHA,
        GITHUB_OUTPUT: out,
        GITHUB_EVENT_NAME: 'schedule',
      });
      execFileSync('node', [SCRIPT], { env, encoding: 'utf8' });
      expect(readFileSync(out, 'utf8')).toContain('push=false\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // VM-1964: two main pushes whose meta jobs looked the day's tags up at the same time used to publish the same `.N`.
  it('claims the nightly tag before the build: a concurrent claim moves the loser to the next .N (VM-1964)', () => {
    const day = '0.5.2-nightly.20261205';
    const [a, b, c] = ['a', 'b', 'c'].map((x) => x.repeat(40));
    const remote = { [day]: SHA };
    const createTag = (tag, sha) => {
      if (remote[tag]) throw new Error(`! [rejected] ${tag} (already exists)`);
      remote[tag] = sha;
    };
    const input = (sha) => ({ ref: 'refs/heads/main', sha, version: '0.5.2', now });
    // Both look up before either claims: the stale snapshot is what each computes from first.
    const stale = { ...remote };
    let looked = 0;
    const lookUpDayTags = () => (looked++ === 0 ? { ...stale } : { ...remote });
    const first = claimRelease(input(a), { lookUpDayTags: () => ({ ...stale }), createTag });
    const second = claimRelease(input(b), { lookUpDayTags, createTag });
    expect(first.nightly).toBe(`${day}.1`);
    expect(second.nightly).toBe(`${day}.2`);
    expect(second.tags).toContain(`${day}.2`);
    expect(second.tags).not.toContain(`${day}.1`);
    expect(second.ident).toBe(`${day}.2+bbbbbbbb`);
    expect(remote).toEqual({ [day]: SHA, [`${day}.1`]: a, [`${day}.2`]: b });
    // A re-run of one SHA keeps its version and pushes nothing.
    const pushes = [];
    const rerun = claimRelease(input(a), { lookUpDayTags: () => ({ ...remote }), createTag: (t) => pushes.push(t) });
    expect(rerun.nightly).toBe(`${day}.1`);
    expect(pushes).toEqual([]);
    // A failed create that left the tag on this commit (the push went through, its answer was lost) is kept.
    const lost = claimRelease(input(c), {
      lookUpDayTags: () => ({ ...remote }),
      createTag: (tag, sha) => {
        remote[tag] = sha;
        throw new Error('connection reset');
      },
    });
    expect(lost.nightly).toBe(`${day}.3`);
    expect(remote[`${day}.3`]).toBe(c);
    // A push that failed for another reason (rights, network) is an error, not a retry.
    expect(() =>
      claimRelease(input('d'.repeat(40)), {
        lookUpDayTags: () => ({ ...remote }),
        createTag: () => {
          throw new Error('permission denied');
        },
      }),
    ).toThrow(/permission denied/);
    // Losing every race gives up after CLAIM_ATTEMPTS look-ups.
    let calls = 0;
    expect(() =>
      claimRelease(input('e'.repeat(40)), {
        lookUpDayTags: () => ({ ...remote }),
        createTag: (tag) => {
          calls++;
          remote[tag] = 'f'.repeat(40);
          throw new Error('already exists');
        },
      }),
    ).toThrow(/could not claim a nightly tag after/);
    expect(calls).toBe(CLAIM_ATTEMPTS);
    // Builds that publish nothing claim nothing.
    const noClaim = (ref, event) =>
      claimRelease(
        { ...input('d'.repeat(40)), ref, event },
        {
          lookUpDayTags: () => ({}),
          createTag: () => {
            throw new Error('claimed');
          },
        },
      );
    expect(noClaim('refs/heads/develop', 'push').nightly).toBe('');
    expect(noClaim('refs/heads/main', 'pull_request').push).toBe(false);
  });

  it('--claim: overlapping main pushes get distinct tags in a real remote, a re-run keeps its own (VM-1964)', async () => {
    const repos = fixtureRepos(4);
    try {
      const [x, a, b, c] = repos.shas;
      const run = (sha, ...extra) =>
        promisify(execFile)('node', [SCRIPT, '--release-tags-from', repos.remote, ...extra], {
          cwd: repos.work,
          env: scriptEnv({ GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, GITHUB_OUTPUT: '' }),
          encoding: 'utf8',
        }).then(({ stdout }) => /^nightly=(.+)$/m.exec(stdout)?.[1]);
      // Without --claim nothing is pushed (forks, local checks).
      const day = await run(x);
      expect(day).toMatch(/-nightly\.\d{8}$/);
      expect(repos.remoteTags()).toEqual({});
      expect(await run(x, '--claim')).toBe(day);
      expect(repos.remoteTags()).toEqual({ [day]: x });
      // Three main pushes at once: three distinct tags, each on its own commit.
      const got = await Promise.all([a, b, c].map((sha) => run(sha, '--claim')));
      expect(new Set(got).size).toBe(3);
      expect(got.sort()).toEqual([`${day}.1`, `${day}.2`, `${day}.3`]);
      const tags = repos.remoteTags();
      expect(Object.keys(tags).sort()).toEqual([day, `${day}.1`, `${day}.2`, `${day}.3`]);
      expect(new Set(Object.values(tags))).toEqual(new Set([x, a, b, c]));
      // A re-run of one SHA keeps its version, the remote is unchanged.
      const ownB = Object.entries(tags).find(([, sha]) => sha === b)?.[0];
      expect(await run(b, '--claim')).toBe(ownB);
      expect(repos.remoteTags()).toEqual(tags);
      // --claim without a remote is refused.
      const env = scriptEnv({ GITHUB_REF: 'refs/heads/main', GITHUB_SHA: a, GITHUB_OUTPUT: '' });
      expect(() => execFileSync('node', [SCRIPT, '--claim'], { cwd: repos.work, env, stdio: 'pipe' })).toThrow(
        /--claim needs --release-tags-from/,
      );
    } finally {
      repos.done();
    }
  });
});
