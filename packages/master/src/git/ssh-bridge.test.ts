// SSH remotes through the git proxy (tasks VM-960, VM-962): real git clients against the proxy's smart HTTP side, the
// SSH channel replaced by a local `git upload-pack` / `git receive-pack` with the same stdio (SSH itself, the deploy key
// and host key pinning: test/ssh-bridge.it.test.ts against scripts/ssh-it.sh).
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { GitProxyLimiter } from './proxy-limiter.js';
import {
  GitReadProxy,
  projectReadProxyUpstream,
  readProxyName,
  registerGitReadProxy,
  type ProxyPushAudit,
  type ResolvedUpstream,
} from './read-proxy.js';
import { remoteCommand, SshBridge, sshArgv, sshTarget } from './ssh-bridge.js';
import { generateDeployKey } from './ssh.js';

const exec = promisify(execFile);
const RUN = '01M8A0000000000000000SSHB1';
const BRANCH = `vibem/run-${RUN}`;
const REMOTE = 'ssh://git@ssh.example.invalid:2222/srv/r.git';
const PINNED =
  '[ssh.example.invalid]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPinnedPinnedPinnedPinnedPinnedPinnedPin\n';

let tmp: string;
let bare: string;
let seed: string;
let app: FastifyInstance;
let proxyUrl: string;
let token: string;
/** The run's token that may push its own branch (VM-806/VM-962). */
let pushToken: string;
let pushes: ProxyPushAudit[];
let pushLimits: { maxBlobBytes: number; maxBytes: number };
let limiter: GitProxyLimiter;
/** What each ssh start got: argv, env and the key/known_hosts files as they were then. */
let starts: { argv: readonly string[]; env: NodeJS.ProcessEnv; keyMode: number; known: string; key: string }[];
let hostKeyFailures: string[];
/** How the fake SSH channel behaves. */
let mode: 'ok' | 'drop-protocol' | 'host-key' | 'denied' | 'receive-fails';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** The run's git: the proxy URL with the run's token, nothing else configured. */
async function runGit(args: string[], protocol = 2, secret = token): Promise<{ code: number; out: string }> {
  const helper = `!f() { test "$1" = get && echo username=vibem-run && echo password=${secret}; }; f`;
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
  pushes = [];
  pushLimits = { maxBlobBytes: 1 << 20, maxBytes: 8 << 20 };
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
      const service = /^git-(upload-pack|receive-pack) /.exec(argv.at(-1)!)![1]!;
      // A remote that dies after its advertisement (disk full, killed): the push is no `ok`.
      if (mode === 'receive-fails' && service === 'receive-pack')
        return spawn(
          'sh',
          ['-c', 'git receive-pack "$1" </dev/null; echo "fatal: out of space" >&2; exit 1', 'sh', bare],
          {
            env: childEnv,
            stdio: 'pipe',
          },
        );
      return spawn('git', [service, bare], { env: childEnv, stdio: 'pipe' });
    },
  });
  const proxy = new GitReadProxy();
  token = proxy.issue(RUN, 'project').token;
  pushToken = proxy.issue(`${RUN}-push`, 'project', { branch: BRANCH }).token;
  limiter = new GitProxyLimiter();
  const upstream = {
    resolve: (t: { repo: string }): Promise<ResolvedUpstream | undefined> =>
      Promise.resolve(
        t.repo === 'r' ? { ssh: { remote: REMOTE, key, knownHosts: PINNED }, project: 'alpha' } : undefined,
      ),
  };
  const port = await listenOnTestPort(async (p) => {
    app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      upstream,
      undefined,
      undefined,
      {
        mayPush: () => true,
        limits: () => pushLimits,
        onPush: (a) => pushes.push(a),
      },
      limiter,
      bridge,
    );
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

  it('VM-857 limits and stats cover SSH fetches; a read-only token cannot push', async () => {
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
    expect(pushed.out).toMatch(/403|read-only/);
    expect(git(bare, 'branch', '--list', 'vibem/run-x')).toBe('');
    expect(pushes).toEqual([]);
    // An unknown repo is a 404 like for https repos.
    expect((await runGit(['ls-remote', `${proxyUrl}/nope.git`])).code).toBe(1);
  });

  describe('agent pushes of the own run branch over SSH (VM-962)', () => {
    const id = ['-c', 'user.name=a', '-c', 'user.email=a@a'];
    async function session(): Promise<string> {
      const dir = join(tmp, `push-${Math.random().toString(36).slice(2)}`);
      const cloned = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir], 2, pushToken);
      expect(cloned.code, cloned.out).toBe(0);
      git(dir, 'checkout', '--quiet', '-b', BRANCH);
      return dir;
    }
    const change = (dir: string, file: string, content: string | Buffer, message = file) => {
      writeFileSync(join(dir, file), content);
      git(dir, 'add', '-A');
      git(dir, ...id, 'commit', '--quiet', '-m', message);
    };
    const push = (dir: string, ...args: string[]) => runGit(['-C', dir, 'push', ...args], 2, pushToken);
    const receives = () => starts.filter((s) => s.argv.at(-1)!.startsWith('git-receive-pack')).length;

    it('pushes the own branch (create, then fast-forward) over a receive-pack channel; audited', async () => {
      const dir = await session();
      change(dir, 'a.txt', 'a\n', 'first push');
      const first = await push(dir, 'origin', 'HEAD');
      expect(first.code, first.out).toBe(0);
      expect(git(bare, 'log', '-1', '--format=%s', BRANCH)).toBe('first push');
      change(dir, 'b.txt', 'b\n', 'second push');
      const second = await push(dir, '--quiet', 'origin', 'HEAD');
      expect(second.code, second.out).toBe(0);
      expect(git(bare, 'rev-parse', BRANCH)).toBe(git(dir, 'rev-parse', 'HEAD'));
      // A push = the advertisement + the pack: two receive-pack channels each, with the locked-down options.
      expect(receives()).toBe(4);
      for (const s of starts.filter((x) => x.argv.at(-1)!.startsWith('git-receive-pack'))) {
        expect(s.argv.slice(-2)).toEqual(['ssh.example.invalid', "git-receive-pack '/srv/r.git'"]);
        expect(s.argv).toEqual(expect.arrayContaining(['StrictHostKeyChecking=yes', 'BatchMode=yes']));
        expect(s.known).toBe(PINNED);
      }
      await vi.waitFor(() => expect(pushes).toHaveLength(2), { timeout: 10_000 }); // audited at the channel's exit
      expect(pushes.map((p) => [p.project, p.repo, p.result, p.updates[0]!.ref])).toEqual([
        ['alpha', 'r', 'ok', `refs/heads/${BRANCH}`],
        ['alpha', 'r', 'ok', `refs/heads/${BRANCH}`],
      ]);
      expect(pushes[0]!.updates[0]!.old).toBe('0'.repeat(40));
      expect(pushes[1]!.bytes).toBeGreaterThan(0);
      expect(limiter.stats().active).toBe(0);
      await new Promise((r) => setTimeout(r, 50));
      expect(readdirSync(join(tmp, 'ssh-bridge'))).toEqual([]);
    });

    it("refuses main, other branches, tags, force pushes and deletions with VM-806's messages", async () => {
      const dir = await session();
      change(dir, 'a.txt', 'a\n');
      const main = await push(dir, 'origin', 'HEAD:main');
      expect(main.code).not.toBe(0);
      expect(main.out).toMatch(/main changes only through the platform merge/);
      const other = await push(dir, 'origin', 'HEAD:refs/heads/vibem/run-SOMEONEELSE');
      expect(other.code).not.toBe(0);
      expect(other.out).toMatch(/only refs\/heads\/vibem\/run-.* can be pushed/);
      git(dir, 'tag', 'v1');
      const tag = await push(dir, 'origin', 'v1');
      expect(tag.code).not.toBe(0);
      expect(tag.out).toMatch(/tags are not pushed by runs/);
      expect((await push(dir, '--quiet', 'origin', 'HEAD')).code).toBe(0);
      git(dir, ...id, 'commit', '--quiet', '--amend', '-m', 'rewritten');
      const force = await push(dir, '--force', 'origin', 'HEAD');
      expect(force.code).not.toBe(0);
      expect(force.out).toMatch(/non-fast-forward: force pushes are not allowed/);
      const del = await push(dir, 'origin', `:${BRANCH}`);
      expect(del.code).not.toBe(0);
      expect(del.out).toMatch(/deleting your run branch is not allowed/);
      // The remote has the seed on main, the first push on the run branch, no tag and no other branch.
      expect(git(bare, 'log', '-1', '--format=%s', 'main')).toBe('seed');
      expect(git(bare, 'log', '-1', '--format=%s', BRANCH)).toBe('a.txt');
      expect(git(bare, 'tag', '--list')).toBe('');
      expect(git(bare, 'branch', '--list', 'vibem/run-SOMEONEELSE')).toBe('');
      expect(pushes.map((p) => p.result)).toEqual(['refused', 'refused', 'refused', 'ok', 'refused', 'refused']);
      expect(pushes[0]!.reason).toMatch(/platform merge/);
    });

    it('refuses a blob over the limit, a secret and a push over the size limit; nothing reaches the remote', async () => {
      pushLimits.maxBlobBytes = 4096;
      const dir = await session();
      change(dir, 'core.1234', Buffer.alloc(10_000, 7), 'core dump');
      const big = await push(dir, 'origin', 'HEAD');
      expect(big.code).not.toBe(0);
      expect(big.out).toMatch(/core\.1234: .* over the blob limit .*git\.push_max_blob_mb/);
      git(dir, 'reset', '--quiet', '--hard', 'HEAD~1');
      mkdirSync(join(dir, 'conf'), { recursive: true });
      change(dir, 'conf/app.env', `GH=ghp_${'a1B2'.repeat(9)}\n`, 'token');
      const secret = await push(dir, 'origin', 'HEAD');
      expect(secret.code).not.toBe(0);
      expect(secret.out).toMatch(/conf\/app\.env: looks like a secret \(rule github-token\)/);
      git(dir, 'reset', '--quiet', '--hard', 'HEAD~1');
      pushLimits.maxBytes = 2048;
      change(dir, 'noise.bin', randomBytes(64 << 10), 'noise');
      const over = await push(dir, 'origin', 'HEAD');
      expect(over.code).not.toBe(0);
      expect(over.out).toMatch(/over the limit of .*git\.push_max_mb|413/);
      expect(git(bare, 'branch', '--list', BRANCH)).toBe('');
      expect(receives()).toBe(3); // advertisements only: no checked-out push went down a channel
      expect(pushes.map((p) => p.result)).toEqual(['refused', 'refused', 'refused']);
      expect(pushes[1]!.reason).toMatch(/github-token/);
    });

    it('a key filled into a template the remote has is refused: the advertisement says no-thin (VM-1271)', async () => {
      const dir = await session();
      const lines = Array.from({ length: 60 }, (_, i) => `SETTING_${i}=value number ${i} of the deploy configuration`);
      const file = (key: string) =>
        [...lines.slice(0, 30), 'K="-----BEGIN OPENSSH PRIVATE KEY-----', key, '-----END OPENSSH PRIVATE KEY-----"']
          .concat(lines.slice(30))
          .join('\n') + '\n';
      change(dir, 'deploy.env', file('PASTE THE KEY HERE'), 'template');
      expect((await push(dir, 'origin', 'HEAD')).code).toBe(0);
      change(dir, 'deploy.env', file('PASTE THE ED25519 KEY HERE'), 'hint'); // an ordinary change still goes through
      const ordinary = await push(dir, 'origin', 'HEAD');
      expect(ordinary.code, ordinary.out).toBe(0);
      const body = Array.from(
        { length: 6 },
        (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW${i}`,
      );
      change(dir, 'deploy.env', file(body.join('\n')), 'key');
      const secret = await push(dir, 'origin', 'HEAD');
      expect(secret.code).not.toBe(0);
      expect(secret.out).toMatch(/deploy\.env: looks like a secret \(rule private-key\)/);
      expect(git(bare, 'log', '-1', '--format=%s', BRANCH)).toBe('hint');
    });

    it('a remote that fails after the advertisement is audited as upstream_error; the client sees the failure', async () => {
      const dir = await session();
      change(dir, 'a.txt', 'a\n');
      mode = 'receive-fails';
      const failed = await push(dir, 'origin', 'HEAD');
      expect(failed.code).not.toBe(0);
      expect(git(bare, 'branch', '--list', BRANCH)).toBe('');
      // The audit is written when the SSH channel exits, which may be after the client has its answer (VM-1158).
      await vi.waitFor(() => expect(pushes).toHaveLength(1), { timeout: 10_000 });
      expect(pushes[0]).toMatchObject({ result: 'upstream_error' });
      expect(pushes[0]!.reason).toMatch(/git-receive-pack over SSH exited 1/);
    });

    it('a changed host key fails the push with the hint and starts the rescan flow', async () => {
      const dir = await session();
      change(dir, 'a.txt', 'a\n');
      mode = 'host-key';
      const failed = await push(dir, 'origin', 'HEAD');
      expect(failed.code).not.toBe(0);
      expect(failed.out).toMatch(/Host key verification failed/);
      expect(hostKeyFailures).toEqual([REMOTE]);
    });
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
