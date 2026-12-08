// SSH remotes through the master's git proxy end to end (task VM-960) against `scripts/ssh-it.sh` (vibem-test-ssh:
// sshd + a bare repo). Skipped unless VIBEM_IT_SSH_PORT is set. Real ssh with the deploy key and the pinned host keys
// on the master; the client is plain git over smart HTTP with the run's proxy token (it never sees the key). Covers:
// clone over v0 and v2, a branch pushed later fetches, VM-857 stats, the agent's push of its own run branch with VM-806's
// refusals, size/secret checks and audit (VM-962), a changed host key fails with the rescan + inbox flow and accepting
// it unblocks.
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { RemotePoller } from '../src/git/poll.js';
import { GitProxyLimiter } from '../src/git/proxy-limiter.js';
import { GitReadProxy, registerGitReadProxy, type ProxyPushAudit } from '../src/git/read-proxy.js';
import { SshBridge } from '../src/git/ssh-bridge.js';
import { generateDeployKey, KnownHosts, publicKeyOf, sshKeyScan } from '../src/git/ssh.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

const exec = promisify(execFile);
const port = process.env.VIBEM_IT_SSH_PORT;
/** 127.0.0.1 on the host; the container's name inside a run with Docker-in-run (task VM-109). */
const sshHost = process.env.VIBEM_IT_SSH_HOST ?? '127.0.0.1';
const container = process.env.VIBEM_IT_SSH_CONTAINER ?? 'vibem-test-ssh';
const remote = `ssh://git@${sshHost}:${port}/srv/r.git`;
const inContainer = (script: string, user = 'git') =>
  execFileSync('docker', ['exec', '-u', user, container, 'sh', '-c', script], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

describe.skipIf(!port)('SSH remotes through the git proxy (VM-960)', { timeout: 60_000 }, () => {
  let tmp: string;
  let app: FastifyInstance;
  let proxyUrl: string;
  let token: string;
  let pushToken: string;
  const RUN = '01M8A0000000000000000SSHIT1';
  const BRANCH = `vibem/run-${RUN}`;
  const pushes: ProxyPushAudit[] = [];
  const mdb = memoryDb();
  const key = generateDeployKey();
  const kh = new KnownHosts({ repos: mdb.repos });
  const limiter = new GitProxyLimiter();
  const rechecks: Promise<unknown>[] = [];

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

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vibem-sshb-it-'));
    await kh.ensure([remote]);
    const pub = publicKeyOf(key, 'vibemachine-it').public_key;
    execFileSync(
      'docker',
      ['exec', '-i', '-u', 'git', container, 'sh', '-c', 'cat >> /home/git/.ssh/authorized_keys'],
      {
        input: `${pub}\n`,
      },
    );
    const bridge = new SshBridge({
      dir: join(tmp, 'ssh-bridge'),
      onHostKeyFailure: (r) => rechecks.push(kh.recheck(r, null)),
    });
    const proxy = new GitReadProxy();
    token = proxy.issue(RUN, 'project').token;
    pushToken = proxy.issue(`${RUN}-push`, 'project', { branch: BRANCH }).token;
    const upstream = {
      resolve: (t: { repo: string }) =>
        Promise.resolve(
          t.repo === 'r' ? { ssh: { remote, key, knownHosts: kh.lines([remote]) }, project: 'alpha' } : undefined,
        ),
    };
    const p = await listenOnTestPort(async (n) => {
      app = Fastify();
      registerGitReadProxy(
        app,
        proxy,
        upstream,
        undefined,
        undefined,
        {
          mayPush: () => true,
          limits: () => ({ maxBlobBytes: 4096, maxBytes: 8 << 20 }),
          onPush: (a) => pushes.push(a),
        },
        limiter,
        bridge,
      );
      await app.listen({ port: n, host: '0.0.0.0' });
    });
    proxyUrl = `http://127.0.0.1:${p}/git-proxy`;
  });
  afterAll(async () => {
    await app?.close();
    mdb.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it.each([2, 0])('clones over protocol v%i and fetches a branch pushed later', async (protocol) => {
    const dir = join(tmp, `v${protocol}`);
    const cloned = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir], protocol);
    expect(cloned.code, cloned.out).toBe(0);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(inContainer('git -C /srv/r.git rev-parse main'));
    const branch = `vibem/run-later-v${protocol}`;
    const later = inContainer(
      `cd /tmp && rm -rf s && git clone -q /srv/r.git s && cd s && git checkout -qb ${branch} && ` +
        `git -c user.name=it -c user.email=it@it commit -q --allow-empty -m later && git push -q origin ${branch} && ` +
        `git rev-parse HEAD && cd / && rm -rf /tmp/s`,
    );
    const fetched = await runGit(['-C', dir, 'fetch', '--quiet', 'origin'], protocol);
    expect(fetched.code, fetched.out).toBe(0);
    expect(git(dir, 'rev-parse', `origin/${branch}`)).toBe(later);
    expect(git(dir, 'fsck', '--connectivity-only', '--no-progress')).toBe('');
    // The client got the proxy URL only; no key file stayed on the master.
    expect(await readFile(join(dir, '.git', 'config'), 'utf8')).not.toMatch(/PRIVATE KEY|ssh:/);
    await new Promise((r) => setTimeout(r, 100));
    expect(readdirSync(join(tmp, 'ssh-bridge'))).toEqual([]);
  });

  it('VM-857 stats count the SSH fetches', () => {
    const s = limiter.stats();
    expect(s.totals.served).toBeGreaterThanOrEqual(4);
    expect(s.bytes_down).toBeGreaterThan(0);
    expect(s.active).toBe(0);
  });

  it('pushes the own run branch over SSH; main, other branches, tags, force, delete, big blobs and secrets are refused', async () => {
    const dir = join(tmp, 'push');
    const id = ['-c', 'user.name=a', '-c', 'user.email=a@a'];
    const push = (...args: string[]) => runGit(['-C', dir, 'push', ...args], 2, pushToken);
    const remoteRef = (ref: string) => inContainer(`git -C /srv/r.git rev-parse --verify -q ${ref} || true`);
    const mainBefore = remoteRef('main');
    expect((await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, dir], 2, pushToken)).code).toBe(0);
    git(dir, 'checkout', '--quiet', '-b', BRANCH);
    git(dir, ...id, 'commit', '--quiet', '--allow-empty', '-m', 'first');
    const first = await push('origin', 'HEAD');
    expect(first.code, first.out).toBe(0);
    expect(remoteRef(BRANCH)).toBe(git(dir, 'rev-parse', 'HEAD'));
    git(dir, ...id, 'commit', '--quiet', '--allow-empty', '-m', 'second');
    expect((await push('--quiet', 'origin', 'HEAD')).code).toBe(0);
    expect(remoteRef(BRANCH)).toBe(git(dir, 'rev-parse', 'HEAD'));
    const refusals: [string[], RegExp][] = [
      [['origin', 'HEAD:main'], /main changes only through the platform merge/],
      [['origin', 'HEAD:refs/heads/vibem/run-SOMEONEELSE'], /only refs\/heads\/vibem\/run-.* can be pushed/],
    ];
    for (const [args, message] of refusals) {
      const r = await push(...args);
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toMatch(message);
    }
    git(dir, 'tag', 'v1');
    const tag = await push('origin', 'v1');
    expect(tag.out).toMatch(/tags are not pushed by runs/);
    const pushed = git(dir, 'rev-parse', 'HEAD');
    git(dir, ...id, 'commit', '--quiet', '--amend', '--allow-empty', '-m', 'rewritten');
    const force = await push('--force', 'origin', 'HEAD');
    expect(force.out).toMatch(/non-fast-forward: force pushes are not allowed/);
    const del = await push('origin', `:${BRANCH}`);
    expect(del.out).toMatch(/deleting your run branch is not allowed/);
    git(dir, 'reset', '--quiet', '--hard', pushed);
    writeFileSync(join(dir, 'core.1234'), Buffer.alloc(10_000, 7));
    git(dir, 'add', '-A');
    git(dir, ...id, 'commit', '--quiet', '-m', 'core dump');
    const big = await push('origin', 'HEAD');
    expect(big.out).toMatch(/core\.1234: .* over the blob limit/);
    git(dir, 'reset', '--quiet', '--hard', pushed);
    writeFileSync(join(dir, 'app.env'), `GH=ghp_${'a1B2'.repeat(9)}\n`);
    git(dir, 'add', '-A');
    git(dir, ...id, 'commit', '--quiet', '-m', 'token');
    const secret = await push('origin', 'HEAD');
    expect(secret.out).toMatch(/app\.env: looks like a secret \(rule github-token\)/);
    // The remote: main untouched, the run branch at the last good push, no tag, no other branch.
    expect(remoteRef('main')).toBe(mainBefore);
    expect(remoteRef(BRANCH)).toBe(pushed);
    expect(inContainer('git -C /srv/r.git tag --list')).toBe('');
    expect(remoteRef('vibem/run-SOMEONEELSE')).toBe('');
    expect(pushes.map((p) => p.result)).toEqual([
      'ok',
      'ok',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
      'refused',
    ]);
    expect(pushes.every((p) => p.project === 'alpha' && p.repo === 'r' && p.run_id === `${RUN}-push`)).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(readdirSync(join(tmp, 'ssh-bridge'))).toEqual([]);
  });

  it('the remote poller lists the SSH remote with the deploy key and sees a new commit (VM-964)', async () => {
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const project = mdb.repos.projects.create({ slug: 'poll-it', name: 'Poll IT' });
    mdb.repos.repos.create({ project_id: project.id, name: 'r', remote });
    const pollDir = join(tmp, 'ssh-poll');
    const poller = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => '' },
      events,
      sshUpstream: (r) => ({ remote: r.remote, key, knownHosts: kh.lines([r.remote]) }),
      ssh: { dir: pollDir },
      log: (msg, data) => {
        throw new Error(`${msg}: ${String(data?.error)}`);
      },
    });
    expect(await poller.poll()).toBe(0); // baseline
    // A commit on a new branch, made on the remote itself.
    const sha = inContainer(
      'cd /srv/r.git && c=$(git -c user.name=it -c user.email=it@example.invalid commit-tree "main^{tree}" -p main -m polled) && git update-ref refs/heads/poll-it "$c" && echo "$c"',
    );
    expect(await poller.poll()).toBe(1);
    expect(mdb.repos.events.list({ type: 'repo.pushed' }).at(-1)?.data).toMatchObject({
      branch: 'poll-it',
      before: null,
      after: sha,
    });
    expect(readdirSync(pollDir)).toEqual([]);
    inContainer('git -C /srv/r.git update-ref -d refs/heads/poll-it');
  });

  it('a changed host key fails with a hint and becomes pending; accepting it unblocks', async () => {
    const pinned = kh.lines([remote]);
    inContainer('rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && kill -HUP 1', 'root');
    for (let i = 0; ; i++) {
      const keys = await sshKeyScan(sshHost, Number(port)).catch(() => [] as string[]);
      if (keys.length && keys.every((k) => !pinned.includes(k))) break;
      if (i >= 100) throw new Error(`sshd did not offer new host keys (last scan: ${keys.join(', ')})`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const failed = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, join(tmp, 'hk')]);
    expect(failed.code).toBe(1);
    expect(failed.out).toMatch(/Host key verification failed/);
    expect(failed.out).toMatch(/known-hosts accept/);
    expect(rechecks).toHaveLength(1);
    expect(await rechecks[0]).toBe('changed');
    const host = `[${sshHost}]:${port}`;
    expect(mdb.repos.knownHosts.get(host)?.pending_keys?.length).toBeGreaterThan(0);
    expect(kh.accept(host)).not.toBeNull();
    const ok = await runGit(['clone', '--quiet', `${proxyUrl}/r.git`, join(tmp, 'after')]);
    expect(ok.code, ok.out).toBe(0);
  });
});
