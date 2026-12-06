// SSH remotes through the git proxy (task VM-960): real git clients against the proxy's smart HTTP side, the SSH
// channel replaced by a local `git upload-pack` with the same stdio (SSH itself, the deploy key and host key pinning:
// test/ssh-bridge.it.test.ts against scripts/ssh-it.sh).
import { execFile, execFileSync, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { GitProxyLimiter } from './proxy-limiter.js';
import {
  GitReadProxy,
  projectReadProxyUpstream,
  readProxyName,
  registerGitReadProxy,
  type ResolvedUpstream,
} from './read-proxy.js';
import { remoteCommand, SshBridge, sshArgv, sshTarget } from './ssh-bridge.js';
import { generateDeployKey } from './ssh.js';

const exec = promisify(execFile);
const RUN = '01M8A0000000000000000SSHB1';
const REMOTE = 'ssh://git@ssh.example.invalid:2222/srv/r.git';
const PINNED =
  '[ssh.example.invalid]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPinnedPinnedPinnedPinnedPinnedPinnedPin\n';

let tmp: string;
let bare: string;
let seed: string;
let app: FastifyInstance;
let proxyUrl: string;
let token: string;
let limiter: GitProxyLimiter;
/** What each ssh start got: argv, env and the key/known_hosts files as they were then. */
let starts: { argv: readonly string[]; env: NodeJS.ProcessEnv; keyMode: number; known: string; key: string }[];
let hostKeyFailures: string[];
/** How the fake SSH channel behaves. */
let mode: 'ok' | 'drop-protocol' | 'host-key' | 'denied';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** The run's git: the proxy URL with the run's token, nothing else configured. */
async function runGit(args: string[], protocol = 2): Promise<{ code: number; out: string }> {
  const helper = `!f() { test "$1" = get && echo username=vibem-run && echo password=${token}; }; f`;
  try {
    const { stdout, stderr } = await exec(
      'git',
      ['-c', `credential.helper=${helper}`, '-c', `protocol.version=${protocol}`, ...args],
      { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } },
    );
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { code: 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

function commit(file: string, message: string, branch = 'main'): string {
  git(seed, 'checkout', '--quiet', '-B', branch);
  execFileSync('sh', ['-c', 'echo "$2" > "$1"', 'sh', join(seed, file), message]);
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
  git(seed, 'push', '--quiet', bare, branch);
  git(seed, 'checkout', '--quiet', 'main');
  return git(seed, 'rev-parse', branch);
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-sshb-'));
  bare = join(tmp, 'r.git');
  seed = join(tmp, 'seed');
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  commit('README.md', 'seed');
  starts = [];
  hostKeyFailures = [];
  mode = 'ok';
  const key = generateDeployKey();
  const bridge = new SshBridge({
    dir: join(tmp, 'ssh-bridge'),
    onHostKeyFailure: (remote) => hostKeyFailures.push(remote),
    // The SSH channel: plain stdio of the remote's `git-upload-pack '<path>'`, here a local one.
    spawnSsh: (argv, env) => {
      const keyFile = argv[argv.indexOf('-i') + 1]!;
      const knownFile = /UserKnownHostsFile=(.*)$/.exec(argv.find((a) => a.startsWith('UserKnownHostsFile='))!)![1]!;
      starts.push({
        argv,
        env,
        keyMode: statSync(keyFile).mode & 0o777,
        known: readFileSync(knownFile, 'utf8'),
        key: readFileSync(keyFile, 'utf8'),
      });
      if (mode === 'host-key')
        return spawn('sh', ['-c', 'echo "Host key verification failed." >&2; exit 255'], { stdio: 'pipe' });
      if (mode === 'denied')
        return spawn('sh', ['-c', 'echo "git@ssh.example.invalid: Permission denied (publickey)." >&2; exit 255'], {
          stdio: 'pipe',
        });
      const childEnv = { ...process.env, ...env };
      if (mode === 'drop-protocol') delete childEnv.GIT_PROTOCOL; // a stock sshd without AcceptEnv
      return spawn('git', ['upload-pack', bare], { env: childEnv, stdio: 'pipe' });
    },
  });
  const proxy = new GitReadProxy();
  token = proxy.issue(RUN, 'project').token;
  limiter = new GitProxyLimiter();
  const upstream = {
    resolve: (t: { repo: string }): Promise<ResolvedUpstream | undefined> =>
      Promise.resolve(
        t.repo === 'r' ? { ssh: { remote: REMOTE, key, knownHosts: PINNED }, project: 'alpha' } : undefined,
      ),
  };
  const port = await listenOnTestPort(async (p) => {
    app = Fastify();
    registerGitReadProxy(app, proxy, upstream, undefined, undefined, undefined, limiter, bridge);
    await app.listen({ port: p, host: '127.0.0.1' });
  });
  proxyUrl = `http://127.0.0.1:${port}/git-proxy`;
});
afterEach(async () => {
  await app.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('SSH remotes through the git proxy (VM-960)', () => {
  it.each([0, 2])('clones over protocol v%i; later branches fetch; nothing stays on the master', async (protocol) => {
    const dir = join(tmp, `clone-v${protocol}`);
    const cloned = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir], protocol);
    expect(cloned.code, cloned.out).toBe(0);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(bare, 'rev-parse', 'main'));
    expect(git(dir, 'fsck', '--connectivity-only', '--no-progress')).toBe('');
    // A branch pushed after the clone, and main moving on, with local history diverged (several negotiation rounds).
    for (let i = 0; i < 40; i++) {
      execFileSync('sh', ['-c', 'echo "$2" > "$1"', 'sh', join(dir, `local-${i}.md`), String(i)]);
      git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=l', '-c', 'user.email=l@l', 'commit', '--quiet', '-m', `local ${i}`);
    }
    const later = commit('later.md', 'later', 'vibem/run-later');
    const main = commit('main.md', 'main moves');
    const fetched = await runGit(['-C', dir, 'fetch', '--quiet', 'origin'], protocol);
    expect(fetched.code, fetched.out).toBe(0);
    expect(git(dir, 'rev-parse', 'origin/vibem/run-later')).toBe(later);
    expect(git(dir, 'rev-parse', 'origin/main')).toBe(main);
    expect(git(dir, 'fsck', '--connectivity-only', '--no-progress')).toBe('');
    // Every request was its own SSH channel with the locked-down options, the deploy key (0600) and the pinned keys.
    expect(starts.length).toBeGreaterThanOrEqual(protocol === 2 ? 4 : 3);
    for (const s of starts) {
      expect(s.argv.slice(-2)).toEqual(['ssh.example.invalid', "git-upload-pack '/srv/r.git'"]);
      expect(s.argv).toEqual(
        expect.arrayContaining(['StrictHostKeyChecking=yes', 'BatchMode=yes', 'IdentitiesOnly=yes']),
      );
      expect(s.argv).toEqual(
        expect.arrayContaining(['ProxyCommand=none', 'ClearAllForwardings=yes', 'PermitLocalCommand=no']),
      );
      expect(s.argv).toEqual(expect.arrayContaining(['-p', '2222', '-l', 'git', '-F', '/dev/null']));
      expect(s.keyMode).toBe(0o600);
      expect(s.key).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----/);
      expect(s.known).toBe(PINNED);
      if (protocol === 2) expect(s.env.GIT_PROTOCOL).toBe('version=2');
    }
    // The key files are gone once each channel ended (no disk use, no key left behind).
    await new Promise((r) => setTimeout(r, 50));
    expect(readdirSync(join(tmp, 'ssh-bridge'))).toEqual([]);
  });

  it('a server that drops GIT_PROTOCOL (stock sshd) answers v0; the v2 client takes it', async () => {
    mode = 'drop-protocol';
    const dir = join(tmp, 'clone-drop');
    const cloned = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir], 2);
    expect(cloned.code, cloned.out).toBe(0);
    commit('x.md', 'x');
    expect((await runGit(['-C', dir, 'fetch', '--quiet', 'origin'], 2)).code).toBe(0);
    expect(git(dir, 'rev-parse', 'origin/main')).toBe(git(bare, 'rev-parse', 'main'));
  });

  it('a changed host key fails with a hint and starts the rescan + inbox flow; a refused key says how to add it', async () => {
    mode = 'host-key';
    const failed = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, join(tmp, 'hk')]);
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/Host key verification failed/);
    expect(failed.out).toMatch(/known-hosts accept/);
    expect(hostKeyFailures).toEqual([REMOTE]);
    mode = 'denied';
    const denied = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, join(tmp, 'pk')]);
    expect(denied.code).toBe(1);
    expect(denied.out).toMatch(/deploy key/);
    expect(hostKeyFailures).toEqual([REMOTE]);
  });

  it('VM-857 limits and stats cover SSH fetches; pushes to SSH remotes are refused until VM-962', async () => {
    const dir = join(tmp, 'clone-stats');
    expect((await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir])).code).toBe(0);
    const stats = limiter.stats();
    expect(stats.totals.served).toBeGreaterThanOrEqual(1);
    expect(stats.bytes_down).toBeGreaterThan(0);
    expect(stats.bytes_up).toBeGreaterThan(0);
    expect(stats.active).toBe(0);
    git(dir, '-c', 'user.name=a', '-c', 'user.email=a@a', 'commit', '--quiet', '--allow-empty', '-m', 'x');
    const pushed = await runGit(['-C', dir, 'push', 'origin', 'HEAD:refs/heads/vibem/run-x']);
    expect(pushed.code).toBe(1);
    expect(git(bare, 'branch', '--list', 'vibem/run-x')).toBe('');
    // An unknown repo is a 404 like for https repos.
    expect((await runGit(['ls-remote', `${proxyUrl}/nope.git`])).code).toBe(1);
  });

  it('targets, commands and names of SSH remotes', () => {
    expect(sshTarget('ssh://git@h.example:2222/srv/r.git')).toEqual({
      user: 'git',
      host: 'h.example',
      port: 2222,
      path: '/srv/r.git',
    });
    expect(sshTarget('git@h.example:acme/r.git')).toEqual({
      user: 'git',
      host: 'h.example',
      port: 22,
      path: 'acme/r.git',
    });
    expect(sshTarget('git@h.example:-oProxyCommand=x')).toBeNull();
    expect(sshTarget('https://h.example/r.git')).toBeNull();
    expect(remoteCommand('git-upload-pack', "/srv/it's.git")).toBe(`git-upload-pack '/srv/it'\\''s.git'`);
    expect(readProxyName('git@h.example:acme/r.git')).toBe('r');
    expect(readProxyName('ssh://git@h.example:2222/srv/r.git')).toBe('r');
    const argv = sshArgv(sshTarget(REMOTE)!, '/k', '/kh', 'git-upload-pack x');
    // The host comes after `--`: a host name never becomes an option.
    expect(argv.slice(argv.indexOf('--'))).toEqual(['--', 'ssh.example.invalid', 'git-upload-pack x']);
  });
});

describe('projectReadProxyUpstream with SSH repos (VM-960)', () => {
  const rows = [
    { name: 'workspace', remote: 'git@h.example:acme/shop.git', credential: null, provider_access: false },
    { name: 'lib', remote: 'ssh://git@h.example:2222/srv/lib.git', credential: null, provider_access: false },
  ];
  const repos = {
    runs: { get: (id: string) => (id === 'RUN' ? { project_id: 'p1' } : undefined) },
    projects: {
      get: (id: string) => (id === 'p1' ? { id: 'p1', slug: 'shop' } : undefined),
      getBySlug: (slug: string) => (slug === 'shop' ? { id: 'p1', slug: 'shop' } : undefined),
    },
    repos: { list: () => rows },
  };
  const target = (repo: string) => ({ runId: 'RUN', scope: 'project' as const, repo, write: false });

  it('resolves SSH repos by name or remote to the deploy key and pinned keys; none without a key or the option', async () => {
    let key: string | null = 'KEY';
    const up = projectReadProxyUpstream(repos, () => ({}), undefined, {
      key: (id) => (id === 'p1' ? key : null),
      knownHosts: (remote) => `pinned for ${remote}\n`,
    });
    expect(await up.resolve(target('workspace'))).toEqual({
      ssh: { remote: rows[0]!.remote, key: 'KEY', knownHosts: `pinned for ${rows[0]!.remote}\n` },
      project: 'shop',
    });
    expect(await up.resolve(target('shop'))).toMatchObject({ ssh: { remote: rows[0]!.remote } });
    expect(await up.resolve(target('lib'))).toMatchObject({ ssh: { remote: rows[1]!.remote } });
    // A terminal or script session (VM-971) is no run: its grant names the project.
    expect(await up.resolve({ ...target('workspace'), runId: 'TERM' })).toBeUndefined();
    expect(await up.resolve({ ...target('workspace'), runId: 'TERM', projectId: 'p1' })).toMatchObject({
      project: 'shop',
    });
    key = null;
    expect(await up.resolve(target('workspace'))).toBeUndefined();
    expect(await projectReadProxyUpstream(repos, () => ({})).resolve(target('workspace'))).toBeUndefined();
  });
});
