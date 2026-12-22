// Push rights probes of "Test access" (VM-2184) against fake remotes: a smart-HTTP server (`git http-backend`) with a
// write and a read-only credential, and an "ssh" that runs the remote command locally. Nothing is ever pushed.
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Repo } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHttpGit } from '../../../node/test/http-git.js';
import { listenOnTestPort } from '../../test/ports.js';
import { gitLsRemote, httpReceivePackProbe, sshReceivePackProbe } from './poll.js';
import { testRepoAccess, type RepoAccessDeps } from './repo-access.js';
import { generateDeployKey } from './ssh.js';

const WRITER = { username: 'bot', password: 'write-2184' }; // secret-scan: allow (fake)
const READER = { username: 'reader', password: 'read-2184' }; // secret-scan: allow (fake)

let tmp: string;
let bare: string;
let url: string;
let close: () => Promise<void>;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env }).trim();
const refs = () => git(bare, 'for-each-ref', '--format=%(refname) %(objectname)');

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-receive-pack-'));
  bare = join(tmp, 'r.git');
  const seed = join(tmp, 'seed');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'init', '-q', '-b', 'main', seed);
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(seed, 'push', '-q', bare, 'main');
  await listenOnTestPort(async (port) => {
    const s = await startHttpGit(tmp, port, WRITER, { readOnly: READER });
    url = `${s.url}/r.git`;
    close = s.close;
  });
});

afterAll(async () => {
  await close?.();
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

const repo = (over: Partial<Repo> = {}): Repo =>
  ({
    id: 'r1',
    project_id: 'p1',
    name: 'app',
    remote: url,
    credential: 'TOKEN',
    provider_access: false,
    readonly: false,
    role: 'code',
    merge_to: 'main',
    integration: 'direct',
    ...over,
  }) as Repo;

describe('httpReceivePackProbe (VM-2184)', () => {
  it('a write credential gets the receive-pack advertisement, a read-only one 403 and none 401; nothing is pushed', async () => {
    const before = refs();
    expect(await httpReceivePackProbe(url, WRITER)).toEqual({ status: 200, smart: true });
    expect(await httpReceivePackProbe(url, READER)).toEqual({ status: 403, smart: false });
    expect(await httpReceivePackProbe(url, { username: '', password: '' })).toMatchObject({ status: 401 });
    expect(refs()).toBe(before);
  });

  it('asks info/refs of the push service with Basic auth from the credential or the URL, without query or userinfo', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fake = (async (u: URL | string, init?: RequestInit) => {
      seen.push({ url: String(u), auth: new Headers(init?.headers).get('authorization') });
      return new Response('', { status: 403 });
    }) as typeof fetch;
    await httpReceivePackProbe('https://git.example.com/me/app.git/', { username: 'u', password: 'p' }, fake);
    await httpReceivePackProbe('https://x:tok@git.example.com/me/app?x=1#f', { username: '', password: '' }, fake);
    expect(seen).toEqual([
      {
        url: 'https://git.example.com/me/app.git/info/refs?service=git-receive-pack',
        auth: `Basic ${Buffer.from('u:p').toString('base64')}`,
      },
      {
        url: 'https://git.example.com/me/app/info/refs?service=git-receive-pack',
        auth: `Basic ${Buffer.from('x:tok').toString('base64')}`,
      },
    ]);
  });

  it('testRepoAccess over a real smart-http remote: read ok and push refused (403) for a read-only credential', async () => {
    const deps = (cred: typeof WRITER): RepoAccessDeps => ({
      hosts: { get: () => undefined, pin: () => ({}) as never },
      sshKey: () => ({ key: '', secret: null }),
      lsRemoteSsh: () => Promise.reject(new Error('no ssh')),
      lsRemoteHttp: async (r) => ({ heads: await gitLsRemote(r.remote, cred) }),
      pushProbeHttp: (r) => httpReceivePackProbe(r.remote, cred),
    });
    const before = refs();
    expect(await testRepoAccess(repo(), {}, deps(READER))).toMatchObject({
      ok: false,
      heads: 1,
      error: null,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    expect(await testRepoAccess(repo(), {}, deps(WRITER))).toMatchObject({
      ok: true,
      write: { state: 'ok', message: 'push ok' },
    });
    expect(refs()).toBe(before);
  });
});

describe('sshReceivePackProbe (VM-2184)', () => {
  const fakeSsh = (name: string, body: string[]) => {
    const file = join(tmp, name);
    writeFileSync(file, ['#!/bin/sh', ...body, ''].join('\n'));
    chmodSync(file, 0o755);
    return file;
  };
  const up = () => ({ remote: `ssh://git@ssh.example.invalid${bare}`, key: generateDeployKey(), knownHosts: 'x\n' });

  it("runs the remote's git-receive-pack, reads its advertisement and ends without pushing", async () => {
    const log = join(tmp, 'ssh.log');
    const ssh = fakeSsh('ssh-ok', [`printf '%s\\n' "$*" >> '${log}'`, 'for last; do :; done', 'exec sh -c "$last"']);
    const before = refs();
    await sshReceivePackProbe({ dir: join(tmp, 'keys'), sshProgram: ssh }, up());
    expect(refs()).toBe(before);
    expect(execFileSync('cat', [log], { encoding: 'utf8' })).toMatch(/git@ssh\.example\.invalid git-receive-pack '/);
  });

  it("rejects with the host's refusal of a read-only deploy key", async () => {
    const ssh = fakeSsh('ssh-ro', [
      "echo 'ERROR: The key you are authenticating with has been marked as read only.' >&2",
      'exit 1',
    ]);
    await expect(sshReceivePackProbe({ dir: join(tmp, 'keys'), sshProgram: ssh }, up())).rejects.toThrow(
      /marked as read only/,
    );
  });
});
