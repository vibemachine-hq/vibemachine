// Git LFS through the git proxy (VM-2888): real git and git-lfs against the proxy and a smart HTTP upstream with an LFS
// store. Tests that need git-lfs are skipped without it.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit, type HttpGitServer } from '../../../node/test/http-git.js';
import { listenOnTestPort } from '../../test/ports.js';
import { isLocalAddress } from './lfs-upstream.js';
import { GitReadProxy, registerGitReadProxy, type ProxyPushAudit, type ReadTarget } from './read-proxy.js';
import { SshBridge } from './ssh-bridge.js';
import { generateDeployKey } from './ssh.js';

const run = promisify(execFile);
const hasLfs = spawnSync('git-lfs', ['version']).status === 0;
const deployKey = generateDeployKey();
const RUN = '01RUN0000000000000000000001';
const BRANCH = `vibem/run-${RUN}`;
const AUTH = { username: 'owner', password: 'upstream-secret' };
const BASIC = `Basic ${Buffer.from(`${AUTH.username}:${AUTH.password}`).toString('base64')}`;
const oidOf = (text: string) => createHash('sha256').update(text).digest('hex');
const pointerOf = (text: string) =>
  `version https://git-lfs.github.com/spec/v1\noid sha256:${oidOf(text)}\nsize ${text.length}\n`;

let tmp: string;
let upstream: HttpGitServer | undefined;
let front: FastifyInstance | undefined;
let proxy: GitReadProxy;
let base: string;
let pushes: ProxyPushAudit[];
let targets: ReadTarget[];
let commands: string[];
let mayPush: boolean;
let mayFetch: boolean;
const store = () => join(tmp, 'lfs-store');

const git = async (cwd: string, ...args: string[]) => {
  const env = {
    ...process.env,
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
  };
  try {
    const { stdout, stderr } = await run('git', ['-C', cwd, ...args], { env });
    return { code: 0, out: `${stdout}${stderr}`.trim() };
  } catch (err) {
    const e = err as { code?: number; stderr?: string; stdout?: string };
    return { code: e.code ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};

async function start(lfs = true): Promise<void> {
  await listenOnTestPort(async (p) => {
    upstream = await startHttpGit(join(tmp, 'remotes'), p, AUTH, lfs ? { lfs: store() } : {});
  });
  const port = await listenOnTestPort(async (p) => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      {
        resolve: async (t) => {
          targets.push(t);
          if (t.repo === 'code') return { url: `${upstream!.url}/code.git`, project: 'shop', authorization: BASIC };
          if (t.repo !== 'by-ssh') return undefined;
          return {
            ssh: { remote: 'git@127.0.0.1:acme/code.git', key: deployKey, knownHosts: '' },
            project: 'shop',
          };
        },
      },
      () => mayFetch,
      undefined,
      {
        mayPush: () => mayPush,
        limits: () => ({ maxBlobBytes: 1 << 20, maxBytes: 8 << 20 }),
        onPush: (a) => pushes.push(a),
      },
      undefined,
      // The remote's side of the SSH channel: git on the bare repo, and git-lfs-authenticate like a git host's.
      new SshBridge({
        dir: join(tmp, 'ssh-bridge'),
        spawnSsh: (argv, env) => {
          const command = argv.at(-1)!;
          commands.push(command);
          const service = /^git-(upload-pack|receive-pack) /.exec(command)?.[1];
          if (service)
            return spawn('git', [service, join(tmp, 'remotes', 'code.git')], {
              env: { ...process.env, ...env },
              stdio: 'pipe',
            });
          const answer = JSON.stringify({
            href: `${upstream!.url}/code.git/info/lfs`,
            header: { Authorization: BASIC },
            expires_in: 600,
          });
          return lfs
            ? spawn('printf', ['%s', answer], { stdio: 'pipe' })
            : spawn('sh', ['-c', 'exit 127'], { stdio: 'pipe' });
        },
      }),
    );
    await app.listen({ port: p, host: '127.0.0.1' });
    front = app;
  });
  base = `127.0.0.1:${port}/git-proxy`;
}

/** A clone of the run through the proxy, on its branch. */
async function session(name = 's', repo = 'code'): Promise<string> {
  const { username, token } = proxy.issue(RUN, 'project', { branch: BRANCH });
  const dir = join(tmp, name);
  expect(await git(tmp, 'clone', '-q', `http://${username}:${token}@${base}/${repo}.git`, dir)).toMatchObject({
    code: 0,
  });
  await git(dir, 'checkout', '-q', '-B', BRANCH);
  return dir;
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-proxy-lfs-'));
  pushes = [];
  targets = [];
  commands = [];
  mayPush = mayFetch = true;
  proxy = new GitReadProxy();
  await writeFile(join(tmp, 'gitconfig'), '[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n');
  await mkdir(join(tmp, 'remotes'));
  const seed = join(tmp, 'seed');
  await git(tmp, 'init', '-q', seed);
  await writeFile(join(seed, 'README.md'), 'code\n');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(tmp, 'clone', '-q', '--bare', seed, join(tmp, 'remotes', 'code.git'));
  await git(join(tmp, 'remotes', 'code.git'), 'config', 'http.receivepack', 'true');
});

afterEach(async () => {
  await front?.close();
  await upstream?.close();
  front = undefined;
  upstream = undefined;
  await rm(tmp, { recursive: true, force: true });
});

const remoteTip = () => git(join(tmp, 'remotes', 'code.git'), 'rev-parse', '--verify', '-q', `refs/heads/${BRANCH}`);

describe('Git LFS through the git proxy (VM-2888)', () => {
  it('refuses a push that brings only the pointer of a file the upstream lacks', async () => {
    await start();
    const dir = await session();
    await writeFile(join(dir, 'model.bin'), pointerOf('big contents'));
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'pointer');
    const push = await git(dir, 'push', '--no-verify', 'origin', 'HEAD');
    expect((await remoteTip()).code).not.toBe(0);
    expect(push.code).not.toBe(0);
    expect(push.out).toMatch(/model\.bin.*Git LFS/);
  });

  it.skipIf(!hasLfs)('uploads with the push and downloads in another session', async () => {
    await start();
    const dir = await session();
    // As in a run: the recorded remote rewritten to the proxy, pushes to the proxy by the repo's name.
    const url = (await git(dir, 'config', 'remote.origin.url')).out;
    await git(dir, 'config', `url.${url}.insteadOf`, 'https://git.example.com/acme/code.git');
    await git(dir, 'config', 'remote.origin.url', 'https://git.example.com/acme/code.git');
    await git(dir, 'config', 'remote.origin.pushurl', url);
    await git(dir, 'lfs', 'install', '--local');
    await git(dir, 'lfs', 'track', '*.bin');
    await writeFile(join(dir, 'model.bin'), 'big contents');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'model');
    const push = await git(dir, 'push', 'origin', 'HEAD');
    expect(push, push.out).toMatchObject({ code: 0 });
    expect(existsSync(join(store(), oidOf('big contents')))).toBe(true);
    const other = await session('other');
    await git(other, 'lfs', 'install', '--local');
    await git(other, 'reset', '-q', '--hard', `origin/${BRANCH}`);
    const pull = await git(other, 'lfs', 'pull');
    expect(pull, pull.out).toMatchObject({ code: 0 });
    expect(await readFile(join(other, 'model.bin'), 'utf8')).toBe('big contents');
  });

  it.skipIf(!hasLfs)('an SSH remote: the LFS server its git-lfs-authenticate names', async () => {
    await start();
    const dir = await session('s', 'by-ssh');
    await git(dir, 'lfs', 'install', '--local');
    await git(dir, 'lfs', 'track', '*.bin');
    await writeFile(join(dir, 'model.bin'), 'over ssh');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'model');
    const push = await git(dir, 'push', 'origin', 'HEAD');
    expect(push, push.out).toMatchObject({ code: 0 });
    expect(existsSync(join(store(), oidOf('over ssh')))).toBe(true);
    // One channel per operation: the answer is good for a while.
    expect(commands.filter((c) => c.startsWith('git-lfs-authenticate')).sort()).toEqual([
      "git-lfs-authenticate 'acme/code.git' download",
      "git-lfs-authenticate 'acme/code.git' upload",
    ]);
  });

  it('a server without LFS takes no pointers, over https or SSH; other files pass', async () => {
    await start(false);
    for (const repo of ['by-ssh', 'code']) {
      const dir = await session(repo, repo);
      await writeFile(join(dir, 'model.bin'), pointerOf('big contents'));
      await git(dir, 'add', '.');
      await git(dir, 'commit', '-q', '-m', 'pointer');
      const push = await git(dir, 'push', '--no-verify', 'origin', 'HEAD');
      expect(push.code).not.toBe(0);
      expect(push.out).toMatch(/model\.bin \(Git LFS\).*takes no Git LFS files/);
      expect(pushes.at(-1)).toMatchObject({ result: 'refused' });
    }
    const dir = join(tmp, 'code');
    await writeFile(join(dir, 'model.bin'), `# an example\n${pointerOf('big contents')}`);
    await git(dir, 'commit', '-q', '-a', '--amend', '-m', 'docs');
    expect(await git(dir, 'push', '--no-verify', 'origin', 'HEAD')).toMatchObject({ code: 0 });
  });

  it('downloads with the rights of a fetch, uploads with those of a push; the credential stays on the master', async () => {
    await start();
    const contents = 'big contents';
    const oid = oidOf(contents);
    const object = { oid, size: contents.length };
    const headers = (token: string) => ({ authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}` });
    const batch = (token: string, operation: string, repo = 'code') =>
      front!.inject({
        method: 'POST',
        url: `/git-proxy/${repo}.git/info/lfs/objects/batch`,
        headers: { ...headers(token), 'content-type': 'application/vnd.git-lfs+json' },
        payload: JSON.stringify({ operation, transfers: ['basic'], objects: [object] }),
      });
    const transfer = (token: string, method: 'GET' | 'PUT', size = contents.length) =>
      front!.inject({
        method,
        url: `/git-proxy/code.git/info/lfs/objects/${oid}/${size}`,
        headers: { ...headers(token), ...(method === 'PUT' ? { 'content-type': 'application/octet-stream' } : {}) },
        ...(method === 'PUT' ? { payload: contents } : {}),
      });
    const reader = proxy.issue('01RUN0000000000000000000002').token;
    const writer = proxy.issue(RUN, 'project', { branch: BRANCH }).token;

    expect((await batch('vgr_wrong', 'download')).statusCode).toBe(401);
    expect((await transfer('vgr_wrong', 'GET')).statusCode).toBe(401);
    expect((await batch(reader, 'upload')).statusCode).toBe(403);
    expect((await transfer(reader, 'PUT')).statusCode).toBe(403);
    expect((await batch(writer, 'download', 'other')).statusCode).toBe(404);
    mayPush = false;
    expect((await transfer(writer, 'PUT')).statusCode).toBe(403);
    mayPush = true;
    expect(existsSync(join(store(), oid))).toBe(false);

    const upload = await batch(writer, 'upload');
    expect(upload.statusCode).toBe(200);
    expect(upload.json().objects[0].actions.upload.href).toMatch(
      new RegExp(`/git-proxy/code\\.git/info/lfs/objects/${oid}/${contents.length}$`),
    );
    expect(upload.body).not.toContain(BASIC);
    expect(targets.at(-1)).toMatchObject({ write: true });
    expect((await transfer(writer, 'PUT', 5)).statusCode).toBe(422);
    expect((await transfer(writer, 'PUT')).statusCode).toBe(200);
    expect(await readFile(join(store(), oid), 'utf8')).toBe(contents);
    expect((await batch(writer, 'upload')).json().objects[0].actions).toBeUndefined();

    const download = await batch(reader, 'download');
    expect(download.body).not.toContain(BASIC);
    expect(targets.at(-1)!.write).toBeUndefined();
    expect((await transfer(reader, 'GET')).body).toBe(contents);
    mayFetch = false;
    expect((await batch(reader, 'download')).statusCode).toBe(403);
    expect((await transfer(reader, 'GET')).statusCode).toBe(403);
  });

  it('knows the addresses a transfer may not lead the master to', () => {
    for (const a of [
      '127.0.0.1',
      '127.9.9.9',
      '0.0.0.0',
      '169.254.169.254',
      '::1',
      '::',
      'fe80::1',
      '::ffff:127.0.0.1',
    ])
      expect(isLocalAddress(a), a).toBe(true);
    for (const a of ['192.0.2.7', '10.0.1.7', '2001:db8::1', 'localhost']) expect(isLocalAddress(a), a).toBe(false);
  });
});
