// Upstream ancestry of the proxy's force check (VM-1999): real git against a local bare repo over the SSH transport,
// the SSH program replaced by a script that runs the remote command locally (as ssh-merge.test.ts); the https path runs
// through the proxy in read-proxy-ff.test.ts.
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitPushAncestry } from './push-ancestry.js';
import { generateDeployKey } from './ssh.js';

let tmp: string;
let bare: string;
let seed: string;
let fakeSsh: string;
let log: string;
let key: string;

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
const commit = (msg: string) => {
  writeFileSync(join(seed, 'f.txt'), `${msg}\n`);
  git(seed, 'add', '.');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', msg);
  return git(seed, 'rev-parse', 'HEAD');
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-push-ancestry-'));
  bare = join(tmp, 'r.git');
  seed = join(tmp, 'seed');
  log = join(tmp, 'ssh.log');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'init', '-q', '-b', 'main', seed);
  git(seed, 'remote', 'add', 'origin', bare);
  fakeSsh = join(tmp, 'fake-ssh');
  writeFileSync(
    fakeSsh,
    ['#!/bin/sh', `printf '%s\\n' "$*" >> '${log}'`, 'for last; do :; done', 'exec sh -c "$last"', ''].join('\n'),
  );
  chmodSync(fakeSsh, 0o755);
  key = generateDeployKey();
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const ssh = () => ({
  ssh: { remote: `ssh://git@ssh.example.invalid:2222${bare}`, key, knownHosts: 'pinned-line\n' },
  project: 'shop',
});
const ancestry = () =>
  gitPushAncestry({ dir: join(tmp, 'data', 'ancestry'), ssh: { dir: join(tmp, 'data', 'ssh'), sshProgram: fakeSsh } });

describe('gitPushAncestry (VM-1999)', () => {
  it('tells over SSH whether the old tip is under a boundary commit the upstream has', async () => {
    const base = commit('base');
    const s1 = commit('task A'); // the run branch tip, fast-forwarded into main by the per-task merge
    const o = commit('other run'); // main moved on: the boundary of the run's next push
    git(seed, 'push', '-q', 'origin', 'main');
    git(seed, 'push', '-q', 'origin', `${s1}:refs/heads/vibem/run-1`);
    const check = ancestry();
    expect(await check(ssh(), s1, [o])).toBe(true);
    expect(await check(ssh(), s1, [s1])).toBe(true);
    // Incremental: the cache keeps what it fetched; a rewrite (old not under the boundary) is no fast-forward.
    expect(await check(ssh(), s1, [base])).toBe(false);
    expect(await check(ssh(), o, [base, s1])).toBe(false);
    // Over the deploy key's locked-down ssh, never the host's config.
    expect(readFileSync(log, 'utf8')).toMatch(/-F \/dev\/null -i \S+id_deploy .*StrictHostKeyChecking=yes/);
  });

  it('answers false for commits the upstream lacks, bad input and SSH without its options', async () => {
    const s1 = commit('task A');
    git(seed, 'push', '-q', 'origin', 'main');
    const unknown = 'f'.repeat(40);
    expect(await ancestry()(ssh(), s1, [unknown])).toBe(false);
    expect(await ancestry()(ssh(), unknown, [s1])).toBe(false);
    expect(await ancestry()(ssh(), s1, [])).toBe(false);
    expect(await ancestry()(ssh(), 'HEAD', [s1])).toBe(false);
    expect(await ancestry()(ssh(), s1, ['--upload-pack=x'])).toBe(false);
    expect(await gitPushAncestry({ dir: join(tmp, 'data', 'ancestry') })(ssh(), s1, [s1])).toBe(false);
  });
});
