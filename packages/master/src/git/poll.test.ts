// Polling of generic remotes (task 334): external pushes become repo.pushed events; own run branches and merges don't.
import { execFileSync } from 'node:child_process';
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXAMPLE_RUN_ID } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { gitLsRemote, gitLsTags, RemotePoller, type RemoteHeads } from './poll.js';
import { parseRefUpdates } from './ref-events.js';
import { generateDeployKey } from './ssh.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let remote: RemoteHeads;
let clock: number;
const sha = (c: string) => c.repeat(40);

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  remote = { main: sha('a') };
  clock = Date.parse('2026-11-24T12:00:00Z'); // memoryDb's clock starts 2026-11-24T10:00Z
});
afterEach(() => mdb.close());

function poller(seen: { url: string; user: string }[] = []) {
  return new RemotePoller({
    repos: mdb.repos,
    vault: { reveal: (name) => (name === 'GH' ? 'bot:pw' : 'tok') },
    events,
    now: () => clock,
    lsRemote: (url, cred) => {
      seen.push({ url, user: `${cred.username}:${cred.password}` });
      return Promise.resolve({ ...remote });
    },
  });
}
const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; before: string | null; after: string | null });

describe('RemotePoller (task 334)', () => {
  it('baseline first, then external moves, new and deleted branches; run branches and own merges are ignored', async () => {
    const gen = mdb.repos.repos.create({
      project_id: projectId,
      name: 'gen',
      remote: 'https://github.com/o/gen.git',
      credential: 'GH',
    });
    mdb.repos.repos.create({ project_id: projectId, name: 'prov', remote: 'http://gitea/o/prov.git' });
    const seen: { url: string; user: string }[] = [];
    const p = poller(seen);
    expect(await p.poll()).toBe(0); // baseline
    expect(seen).toEqual([{ url: 'https://github.com/o/gen.git', user: 'bot:pw' }]); // only the generic repo

    remote = { main: sha('b'), feature: sha('c'), [`vibem/run-${EXAMPLE_RUN_ID}`]: sha('d') };
    expect(await p.poll()).toBe(2);
    expect(pushed()).toEqual([
      expect.objectContaining({ branch: 'main', before: sha('a'), after: sha('b') }),
      expect.objectContaining({ branch: 'feature', before: null, after: sha('c') }),
    ]);
    expect(mdb.repos.events.list({ type: 'repo.pushed' })[0]).toMatchObject({ project_id: projectId });

    // Our own merge moved main: no event. The feature branch was deleted: event.
    events.publish({
      type: 'run.merged',
      actor: 'system',
      project_id: projectId,
      summary: 'merged',
      data: {
        repo: 'gen',
        branch: `vibem/run-${EXAMPLE_RUN_ID}`,
        base: 'main',
        result: { status: 'merged', sha: sha('e') },
      },
    });
    remote = { main: sha('e') };
    expect(await p.poll()).toBe(1);
    expect(pushed().at(-1)).toMatchObject({ branch: 'feature', before: sha('c'), after: null });
    expect(gen.credential).toBe('GH');
  });

  it('run branches of a code repo are told by the workspace repo’s pattern (VM-2932)', async () => {
    mdb.repos.repos.create({
      project_id: projectId,
      name: 'ws',
      role: 'workspace',
      agent_branch_pattern: '{run}-team',
    });
    mdb.repos.repos.create({ project_id: projectId, name: 'gen', remote: 'https://h/o/gen.git', credential: 'GH' });
    const p = poller();
    await p.poll();
    remote = { ...remote, [`${EXAMPLE_RUN_ID}-team`]: sha('b'), 'my-team': sha('c') };
    expect(await p.poll()).toBe(1);
    expect(pushed().map((e) => e.branch)).toEqual(['my-team']);
  });

  it('tags (VM-1128): baseline first, then repo.tagged for new and moved tags, not for deleted ones', async () => {
    mdb.repos.repos.create({ project_id: projectId, name: 'gen', remote: 'https://h/o/gen.git', credential: 'GH' });
    let tags: RemoteHeads = { v1: sha('1') };
    const p = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => 'bot:pw' },
      events,
      now: () => clock,
      lsRemote: () => Promise.resolve({ ...remote }),
      lsTags: () => Promise.resolve({ ...tags }),
    });
    expect(await p.poll()).toBe(0);
    tags = { v1: sha('2'), v2: sha('3') };
    expect(await p.poll()).toBe(2);
    tags = { v2: sha('3') };
    expect(await p.poll()).toBe(0);
    const tagged = mdb.repos.events.list({ type: 'repo.tagged', order: 'asc' });
    expect(tagged.map((e) => e.data)).toEqual([
      expect.objectContaining({ repo: 'gen', tag: 'v1', sha: sha('2') }),
      expect.objectContaining({ repo: 'gen', tag: 'v2', sha: sha('3') }),
    ]);
    expect(tagged[1]!.summary).toBe(`gen: tag v2 pushed on the remote (${sha('3').slice(0, 12)})`);
    expect(pushed()).toEqual([]);
  });

  it('parseRefUpdates reads post-receive lines; all-zero ids are no commit', () => {
    const zero = '0'.repeat(40);
    expect(parseRefUpdates(`${zero} ${sha('a')} refs/tags/v1\n${sha('b')} ${zero} refs/heads/x\ngarbage\n`)).toEqual([
      { ref: 'refs/tags/v1', before: null, after: sha('a') },
      { ref: 'refs/heads/x', before: sha('b'), after: null },
    ]);
  });

  it('honours git.poll_minutes (0 = off) and survives remote failures', async () => {
    mdb.repos.repos.create({ project_id: projectId, name: 'gen', remote: 'https://h/o/gen.git', credential: 'GH' });
    const seen: { url: string; user: string }[] = [];
    const p = poller(seen);
    await p.tick();
    await p.tick(); // not due yet (default 5 min)
    expect(seen).toHaveLength(1);
    clock += 5 * 60_000;
    await p.tick();
    expect(seen).toHaveLength(2);
    mdb.repos.config.put({ git: { poll_minutes: 0 } });
    clock += 60 * 60_000;
    await p.tick();
    expect(seen).toHaveLength(2);

    const logs: string[] = [];
    const failing = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => 'x' },
      lsRemote: () => Promise.reject(new Error('401')),
      log: (msg) => logs.push(msg),
    });
    expect(await failing.poll()).toBe(0);
    expect(logs).toEqual(['remote poll failed']);
  });

  it('gitLsRemote lists the heads, gitLsTags the tags of a smart-HTTP remote with the credential', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-poll-'));
    try {
      const bare = join(tmp, 'r.git');
      execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
      const work = join(tmp, 'w');
      execFileSync('git', ['init', '--quiet', '-b', 'main', work]);
      execFileSync('git', [
        '-C',
        work,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'x',
      ]);
      execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'tag', '-a', '-m', 'r', 'v1']);
      execFileSync('git', ['-C', work, 'tag', 'light']);
      execFileSync('git', ['-C', work, 'push', '--quiet', bare, 'main', 'main:dev', 'v1', 'light']);
      const head = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      let url = '';
      let close: () => Promise<void> = () => Promise.resolve();
      await listenOnTestPort(async (port) => {
        const s = await startHttpGit(tmp, port, { username: 'bot', password: 'poll-334' });
        url = `${s.url}/r.git`;
        close = s.close;
      });
      try {
        expect(await gitLsRemote(url, { username: 'bot', password: 'poll-334' })).toEqual({ main: head, dev: head });
        // Annotated tags name their commit, not the tag object (VM-1128).
        expect(await gitLsTags(url, { username: 'bot', password: 'poll-334' })).toEqual({ v1: head, light: head });
        await expect(gitLsRemote(url, { username: 'bot', password: 'wrong' })).rejects.toThrow(/ls-remote/);
      } finally {
        await close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('SSH remotes in the poller (VM-964)', () => {
  let tmp: string;
  afterEach(async () => {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  it("lists an SSH remote with the repo's key and the pinned host keys; new commits become repo.pushed and repo.tagged", async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vibem-poll-ssh-'));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
    const bare = join(tmp, 'r.git');
    const seed = join(tmp, 'seed');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
    git(tmp, 'init', '-q', '-b', 'main', seed);
    git(seed, 'remote', 'add', 'origin', bare);
    const commit = (msg: string) => {
      git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', msg);
      git(seed, 'push', '-q', 'origin', 'main');
    };
    commit('init');
    // The "ssh" git runs: records its argv, then runs the remote command (the last arg) here.
    const log = join(tmp, 'ssh.log');
    const fakeSsh = join(tmp, 'fake-ssh');
    writeFileSync(
      fakeSsh,
      ['#!/bin/sh', `printf '%s\\n' "$*" >> '${log}'`, 'for last; do :; done', 'exec sh -c "$last"', ''].join('\n'),
    );
    chmodSync(fakeSsh, 0o755);
    const remoteUrl = `ssh://git@ssh.example.invalid:2222${bare}`;
    const repo = mdb.repos.repos.create({ project_id: projectId, name: 'ssh-repo', remote: remoteUrl });
    const asked: string[] = [];
    const keyDir = join(tmp, 'data', 'ssh-poll');
    const p = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => '' },
      events,
      now: () => clock,
      sshUpstream: (r) => {
        asked.push(r.name);
        return { remote: r.remote, key: generateDeployKey(), knownHosts: 'pinned-line\n' };
      },
      ssh: { dir: keyDir, sshProgram: fakeSsh },
    });
    expect(await p.poll()).toBe(0); // baseline
    expect(asked).toEqual(['ssh-repo']);
    commit('external work');
    git(seed, 'tag', 'v1.0.0');
    git(seed, 'push', '-q', 'origin', 'v1.0.0');
    expect(await p.poll()).toBe(2);
    const head = git(seed, 'rev-parse', 'HEAD');
    expect(pushed()).toEqual([expect.objectContaining({ branch: 'main', after: head })]);
    expect(mdb.repos.events.list({ type: 'repo.tagged' })[0]).toMatchObject({
      data: expect.objectContaining({ repo: repo.name, tag: 'v1.0.0' }),
    });
    // The locked-down options, port and host from the remote; the key dir is gone afterwards.
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('-F /dev/null');
    expect(calls).toContain('StrictHostKeyChecking=yes');
    expect(calls).toMatch(/-p 2222 git@ssh\.example\.invalid git-upload-pack/);
    expect(readdirSync(keyDir)).toEqual([]);
  });

  it('without sshUpstream SSH repos are not polled; an unreachable one is logged and skipped', async () => {
    mdb.repos.repos.create({ project_id: projectId, name: 's', remote: 'git@ssh.example.invalid:o/s.git' });
    const seen: { url: string; user: string }[] = [];
    expect(await poller(seen).poll()).toBe(0);
    expect(seen).toEqual([]);
    const logs: string[] = [];
    const p = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => '' },
      events,
      now: () => clock,
      sshUpstream: () => null,
      log: (msg, data) => logs.push(`${msg} ${String(data?.error)}`),
    });
    expect(await p.poll()).toBe(0);
    expect(logs).toEqual(['remote poll failed no deploy key or host key for this SSH remote on the master']);
  });
});
