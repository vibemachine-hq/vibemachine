// Merges of SSH remotes on the master (task VM-963): real git against a local bare repo, the SSH program replaced by a
// script that records its argv and runs the remote command locally (SSH itself: test/ssh-bridge.it.test.ts with
// scripts/ssh-it.sh).
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateDeployKey } from './ssh.js';
import { SshMerger } from './ssh-merge.js';

let tmp: string;
let bare: string;
let seed: string;
let fakeSsh: string;
let log: string;
let mergeDir: string;
let key: string;

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
const commit = (file: string, text: string, msg: string) => {
  writeFileSync(join(seed, file), text);
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', msg);
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-ssh-merge-'));
  bare = join(tmp, 'r.git');
  seed = join(tmp, 'seed');
  log = join(tmp, 'ssh.log');
  mergeDir = join(tmp, 'data', 'ssh-merge');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', bare);
  commit('a.txt', 'a\n', 'init');
  git(seed, 'push', '-q', 'origin', 'main');
  // The "ssh" git runs: records argv and the key file's state, then runs the remote command (the last arg) here.
  fakeSsh = join(tmp, 'fake-ssh');
  writeFileSync(
    fakeSsh,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> '${log}'`,
      'prev=""; for a in "$@"; do if [ "$prev" = "-i" ]; then stat -c %a "$a" >> ' +
        `'${log}'` +
        '; head -1 "$a" >> ' +
        `'${log}'` +
        '; fi; prev="$a"; done',
      'for last; do :; done',
      'exec sh -c "$last"',
      '',
    ].join('\n'),
  );
  chmodSync(fakeSsh, 0o755);
  key = generateDeployKey();
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const merger = (onHostKeyFailure?: (remote: string) => void) =>
  new SshMerger({ dir: mergeDir, sshProgram: fakeSsh, ...(onHostKeyFailure ? { onHostKeyFailure } : {}) });
const up = () => ({ remote: `ssh://git@ssh.example.invalid:2222${bare}`, key, knownHosts: 'pinned-line\n' });

describe('SshMerger (VM-963)', () => {
  it('pins the reviewed commit over SSH and refuses unrelated work (VM-1995)', async () => {
    git(seed, 'checkout', '-qb', 'vibem/run-1');
    commit('a.txt', 'reviewed', 'review');
    const sha = git(seed, 'rev-parse', 'HEAD');
    commit('later.txt', 'partial', 'later');
    const later = git(seed, 'rev-parse', 'HEAD');
    git(seed, 'push', '-q', 'origin', 'vibem/run-1');
    git(seed, 'checkout', '-qb', 'other', 'main');
    commit('other.txt', 'other', 'foreign');
    git(seed, 'push', '-q', 'origin', 'other');
    const input = { head: 'vibem/run-1', base: 'main', title: 'Review' };
    expect(await merger().merge(up(), { ...input, sha: git(seed, 'rev-parse', 'HEAD') })).toMatchObject({
      status: 'missing',
    });
    expect(await merger().merge(up(), { ...input, sha })).toEqual({ status: 'fast_forward', sha });
    expect(git(bare, 'rev-parse', 'main')).toBe(sha);
    expect(git(bare, 'rev-parse', input.head)).toBe(later);
  });

  it('fast-forwards base to head over SSH with the deploy key, deletes head and leaves nothing behind', async () => {
    git(seed, 'checkout', '-qb', 'vibem/run-1');
    commit('b.txt', 'b\n', 'work');
    git(seed, 'push', '-q', 'origin', 'vibem/run-1');
    const head = git(seed, 'rev-parse', 'HEAD');
    const res = await merger().merge(up(), { head: 'vibem/run-1', base: 'main', title: 'Merge', deleteHead: true });
    expect(res).toEqual({ status: 'fast_forward', sha: head });
    expect(git(bare, 'rev-parse', 'main')).toBe(head);
    expect(git(bare, 'branch', '--list', 'vibem/run-1')).toBe('');
    // The locked-down ssh options, the pinned known_hosts and a 0600 OpenSSH key; port and host from the remote.
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('-F /dev/null');
    expect(calls).toContain('StrictHostKeyChecking=yes');
    expect(calls).toContain('IdentitiesOnly=yes');
    expect(calls).toContain('ProxyCommand=none');
    expect(calls).toMatch(/-p 2222 git@ssh\.example\.invalid git-upload-pack/);
    expect(calls).toContain('git-receive-pack');
    expect(calls).toContain('600\n-----BEGIN OPENSSH PRIVATE KEY-----');
    // The per-merge dir (key file, bare repo) is gone.
    expect(readdirSync(mergeDir)).toEqual([]);
  });

  it('a remote that refuses to delete its default branch gives a warning, the merge counts (VM-3177)', async () => {
    git(seed, 'checkout', '-qb', 'vibem/run-1');
    commit('b.txt', 'b\n', 'work');
    git(seed, 'push', '-q', 'origin', 'vibem/run-1');
    git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/vibem/run-1');
    const sha = git(seed, 'rev-parse', 'HEAD');
    const input = { head: 'vibem/run-1', base: 'main', title: 'Merge', deleteHead: true };
    expect(await merger().merge(up(), input)).toEqual({
      status: 'fast_forward',
      sha,
      cleanup: expect.stringContaining('vibem/run-1'),
    });
    expect(git(bare, 'rev-parse', 'main')).toBe(sha);
  });

  it('merges diverged branches with a merge commit, reports conflicts without changing base, up to date and missing', async () => {
    git(seed, 'checkout', '-qb', 'feature');
    commit('b.txt', 'b\n', 'feature');
    git(seed, 'push', '-q', 'origin', 'feature');
    git(seed, 'checkout', '-q', 'main');
    commit('c.txt', 'c\n', 'main moves');
    git(seed, 'push', '-q', 'origin', 'main');
    const merged = await merger().merge(up(), {
      head: 'feature',
      base: 'main',
      title: 'Merge feature (VM-1)',
      identity: { name: 'Shop Bot', email: 'bot@shop.example' },
    });
    expect(merged.status).toBe('merged');
    // The project's identity (VM-1337) as author and committer.
    expect(git(bare, 'log', '-1', '--format=%s|%an <%ae>|%cn <%ce>', 'main')).toBe(
      'Merge feature (VM-1)|Shop Bot <bot@shop.example>|Shop Bot <bot@shop.example>',
    );
    expect(git(bare, 'ls-tree', '--name-only', 'main').split('\n').sort()).toEqual(['a.txt', 'b.txt', 'c.txt']);
    // Up to date: head is already in base.
    expect(await merger().merge(up(), { head: 'feature', base: 'main', title: 'x' })).toEqual({ status: 'up_to_date' });
    // Conflict.
    const before = git(bare, 'rev-parse', 'main');
    git(seed, 'fetch', '-q', 'origin');
    git(seed, 'checkout', '-qb', 'clash', 'origin/main');
    commit('a.txt', 'clash\n', 'clash');
    git(seed, 'push', '-q', 'origin', 'clash');
    git(seed, 'checkout', '-q', 'main');
    git(seed, 'reset', '-q', '--hard', 'origin/main');
    commit('a.txt', 'other\n', 'other');
    git(seed, 'push', '-q', 'origin', 'main');
    const mainNow = git(bare, 'rev-parse', 'main');
    expect(mainNow).not.toBe(before);
    const conflict = await merger().merge(up(), { head: 'clash', base: 'main', title: 'x' });
    expect(conflict).toEqual({ status: 'conflict', files: ['a.txt'] });
    expect(git(bare, 'rev-parse', 'main')).toBe(mainNow);
    expect(await merger().merge(up(), { head: 'nope', base: 'main', title: 'x' })).toEqual({
      status: 'missing',
      message: 'branch nope does not exist',
    });
  });

  it('creates a missing base at head (an empty remote) and refuses unsafe branch names', async () => {
    git(seed, 'push', '-q', 'origin', 'main:refs/heads/work');
    const res = await merger().merge(up(), { head: 'work', base: 'develop', title: 'x' });
    expect(res).toEqual({ status: 'fast_forward', sha: git(bare, 'rev-parse', 'work') });
    expect(git(bare, 'rev-parse', 'develop')).toBe(git(bare, 'rev-parse', 'work'));
    await expect(merger().merge(up(), { head: '-x', base: 'main', title: 'x' })).rejects.toThrow(/invalid branch/);
    await expect(merger().merge(up(), { head: 'a..b', base: 'main', title: 'x' })).rejects.toThrow(/invalid branch/);
  });

  it('reports a host key mismatch to the rescan hook and fails the merge', async () => {
    writeFileSync(fakeSsh, '#!/bin/sh\necho "Host key verification failed." >&2\nexit 255\n');
    const failures: string[] = [];
    await expect(merger((r) => failures.push(r)).merge(up(), { head: 'main', base: 'x', title: 'x' })).rejects.toThrow(
      /Host key verification failed/,
    );
    expect(failures).toEqual([up().remote]);
    expect(existsSync(mergeDir) ? readdirSync(mergeDir) : []).toEqual([]);
  });
});
