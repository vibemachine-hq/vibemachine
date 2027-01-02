// Read-only git proxy (tasks VM-236, VM-804): real `git` clones and fetches a run's repos through the proxy from a real
// smart HTTP upstream (the built-in provider's git server standing in for Gitea): its project's repos with all branches
// (also ones pushed after the token was issued), every project's for the global controller; other projects' repos,
// pushes and revoked tokens fail.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import {
  GitReadProxy,
  nodeProxyRepos,
  projectReadProxyUpstream,
  registerGitReadProxy,
  type ProxyPushAudit,
  type ReadProxyAccess,
} from './read-proxy.js';

const run = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = async (cwd: string, ...args: string[]) => {
  try {
    const { stdout } = await run('git', ['-C', cwd, ...args], { env: gitEnv });
    return { code: 0, out: stdout.trim() };
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    return { code: e.code ?? 1, out: e.stderr ?? '' };
  }
};
const UPSTREAM_SECRET = 'vbm_upstream-owner-secret';

let tmp: string;
let upstream: FastifyInstance | undefined;
let front: FastifyInstance | undefined;
let proxy: GitReadProxy;
let base: string;

/**
 * Another vitest worker can take a test port between the free-port check and the bind (VM-552: EADDRINUSE 3106):
 * `listenOnTestPort` retries on the next free port, and every attempt gets a fresh Fastify instance (a failed
 * `listen` leaves the old one unusable). A failed attempt's instance is closed before the next one.
 */
async function listenFresh(build: (port: number) => FastifyInstance): Promise<{ app: FastifyInstance; port: number }> {
  let app: FastifyInstance | undefined;
  const port = await listenOnTestPort(async (p) => {
    const next = build(p);
    try {
      await next.listen({ port: p, host: '127.0.0.1' });
    } catch (err) {
      await next.close().catch(() => undefined);
      throw err;
    }
    app = next;
  });
  if (!app) throw new Error('server did not start');
  return { app, port };
}

/** Runs whose role a permissions layer denies git.clone/git.fetch (task VM-898). */
const deniedRuns = new Set<string>();
/** Fetches the proxy audited (VM-804). */
let audited: ReadProxyAccess[] = [];
/** Pushes audited, runs denied git.push_own, push limits (VM-806). */
let pushes: ProxyPushAudit[] = [];
const noPushRuns = new Set<string>();
const pushLimits = { blob: 1 << 20, total: 8 << 20 };
let seeder: BuiltinGitProvider;
let upUrl: string;

/** Two projects on one upstream: `shop` (the runs' own) and `other`; `ext` is a generic remote with a vault credential. */
type Row = { name: string; remote: string; credential: string | null; provider_access: boolean; readonly?: boolean };
const projects = [
  { id: 'p-shop', slug: 'shop' },
  { id: 'p-other', slug: 'other' },
];
const repoRows: Record<string, Row[]> = {};
const runProject: Record<string, string> = {};
const OWN_RUN = '01RUN0000000000000000000001';
const GLOBAL_RUN = '01RUN00000000000000000000GC';

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-read-proxy-'));
  const root = join(tmp, 'git');
  seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
  for (const name of ['shop-code', 'shop-ext', 'other-code']) {
    await seeder.createRepo({ name });
    await seeder.seedFiles({ repo: name, files: [{ path: 'README.md', content: `# ${name}\n` }], message: 'seed' });
  }
  const up = await listenFresh((p) => {
    const app = Fastify();
    const provider = new BuiltinGitProvider({ root, baseUrl: `http://127.0.0.1:${p}/` });
    registerGitHttp(app, provider, (s) => (s === UPSTREAM_SECRET ? { kind: 'owner' } : undefined));
    return app;
  });
  upstream = up.app;
  upUrl = `http://127.0.0.1:${up.port}/git`;
  repoRows['p-shop'] = [
    { name: 'workspace', remote: `${upUrl}/shop-code.git`, credential: null, provider_access: true },
    { name: 'ext', remote: `${upUrl}/shop-ext.git`, credential: 'EXT_CRED', provider_access: false },
  ];
  repoRows['p-other'] = [
    { name: 'workspace', remote: `${upUrl}/other-code.git`, credential: null, provider_access: true },
  ];
  runProject[OWN_RUN] = 'p-shop';
  runProject['01RUN0000000000000000000002'] = 'p-shop';
  runProject['01RUN0000000000000000000009'] = 'p-shop';
  runProject[GLOBAL_RUN] = 'p-shop';
  audited = [];
  pushes = [];
  pushLimits.blob = 1 << 20;
  pushLimits.total = 8 << 20;
  proxy = new GitReadProxy();
  const fr = await listenFresh(() => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      projectReadProxyUpstream(
        {
          runs: { get: (id) => (runProject[id] ? { project_id: runProject[id] } : undefined) },
          projects: {
            get: (id) => projects.find((p) => p.id === id),
            getBySlug: (slug) => projects.find((p) => p.slug === slug),
          },
          repos: { list: (id) => repoRows[id] ?? [] },
        },
        () => ({ gitCredential: async () => ({ username: 'owner', password: UPSTREAM_SECRET }) }),
        // The generic remote's own credential: only the vault knows it.
        { reveal: (name) => (name === 'EXT_CRED' ? `owner:${UPSTREAM_SECRET}` : 'nobody:wrong') },
      ),
      (runId) => !deniedRuns.has(runId),
      (a) => audited.push(a),
      {
        mayPush: (runId) => !noPushRuns.has(runId),
        limits: () => ({ maxBlobBytes: pushLimits.blob, maxBytes: pushLimits.total }),
        onPush: (a) => pushes.push(a),
      },
    );
    return app;
  });
  front = fr.app;
  base = `127.0.0.1:${fr.port}/git-proxy`;
});

afterEach(async () => {
  // A failed setup leaves some of these unset: close what started, never throw over the real error.
  await front?.close();
  await upstream?.close();
  front = undefined;
  upstream = undefined;
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe('git read proxy (task VM-236)', () => {
  it('a run whose role is denied git.clone/git.fetch is refused with 403 before the upstream (VM-898)', async () => {
    const runId = '01RUN0000000000000000000009';
    const { username, token } = proxy.issue(runId);
    deniedRuns.add(runId);
    try {
      const denied = await git(tmp, 'clone', '-q', `http://${username}:${token}@${base}/shop-code.git`, 'denied');
      expect(denied.code).not.toBe(0);
      expect(denied.out).toMatch(/403/);
    } finally {
      deniedRuns.delete(runId);
    }
    const allowed = await git(tmp, 'clone', '-q', `http://${username}:${token}@${base}/shop-code.git`, 'allowed');
    expect(allowed).toMatchObject({ code: 0 });
  });

  it("a run token clones and fetches its own project's repos only; push is refused; a revoked token stops working", async () => {
    const { username, token } = proxy.issue(OWN_RUN);
    const url = (repo: string, secret = token) => `http://${username}:${secret}@${base}/${repo}.git`;
    const clone = await git(tmp, 'clone', '-q', url('shop-code'), 'shop');
    expect(clone).toMatchObject({ code: 0 });
    expect((await git(join(tmp, 'shop'), 'log', '--format=%s')).out).toBe('seed');
    expect((await git(join(tmp, 'shop'), 'fetch', '-q', 'origin')).code).toBe(0);
    // By repo name in the own project, with or without its slug.
    expect((await git(tmp, 'clone', '-q', url('workspace'), 'by-name')).code).toBe(0);
    expect((await git(tmp, 'clone', '-q', url('shop/workspace'), 'by-slug')).code).toBe(0);
    // Another project's repo on the same upstream: not found for a project run (negative test, VM-804).
    for (const [i, path] of ['other-code', 'other/workspace', 'other/other-code', 'nope/workspace'].entries()) {
      const other = await git(tmp, 'clone', '-q', url(path), `other-${i}`);
      expect(other.code).not.toBe(0);
      expect(other.out).toMatch(/not found|404/i);
    }
    // Pushing through the proxy is refused (runs push through their node).
    const shop = join(tmp, 'shop');
    await git(shop, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const push = await git(shop, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    expect(push.code).not.toBe(0);
    expect(push.out).toMatch(/403|read-only/i);
    // A wrong token and a revoked one get 401.
    expect((await git(tmp, 'clone', '-q', url('shop-code', 'vgr_wrong'), 'x1')).code).not.toBe(0);
    proxy.revoke(OWN_RUN);
    const revoked = await git(shop, 'fetch', '-q', 'origin');
    expect(revoked.code).not.toBe(0);
    expect(revoked.out).toMatch(/401|Authentication failed|could not read Username/i);
  });

  it('a new token for the run replaces its earlier one; paths outside the protocol are refused', async () => {
    const first = proxy.issue('01RUN0000000000000000000002');
    const second = proxy.issue('01RUN0000000000000000000002');
    expect(proxy.access(first.token)).toBeUndefined();
    expect(proxy.access(second.token)).toEqual({ runId: '01RUN0000000000000000000002', scope: 'project' });
    const auth = { authorization: `Basic ${Buffer.from(`x:${second.token}`).toString('base64')}` };
    const dumb = await front!.inject({ method: 'GET', url: '/git-proxy/shop-code.git/info/refs', headers: auth });
    expect(dumb.statusCode).toBe(403);
    const head = await front!.inject({ method: 'GET', url: '/git-proxy/shop-code.git/HEAD', headers: auth });
    expect(head.statusCode).toBe(404);
    const recv = await front!.inject({
      method: 'GET',
      url: '/git-proxy/shop-code.git/info/refs?service=git-receive-pack',
      headers: auth,
    });
    expect(recv.statusCode).toBe(403);
    const noAuth = await front!.inject({
      method: 'GET',
      url: '/git-proxy/shop-code.git/info/refs?service=git-upload-pack',
    });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.headers['www-authenticate']).toMatch(/Basic/);
  });

  it('a branch, a commit and a repo that appear after the session started are fetched with the same token (VM-804)', async () => {
    const { username, token } = proxy.issue(OWN_RUN);
    const url = (repo: string) => `http://${username}:${token}@${base}/${repo}.git`;
    expect((await git(tmp, 'clone', '-q', url('shop-code'), 'shop')).code).toBe(0);
    const shop = join(tmp, 'shop');
    // Another run pushes a new branch and main moves on, after this session cloned.
    await seeder.seedFiles({
      repo: 'shop-code',
      branch: 'vibem/run-later',
      files: [{ path: 'later.txt', content: 'later\n' }],
      message: 'pushed mid-session',
    });
    await seeder.seedFiles({ repo: 'shop-code', files: [{ path: 'main.txt', content: 'm\n' }], message: 'main moved' });
    expect((await git(shop, 'fetch', '-q', 'origin')).code).toBe(0);
    expect((await git(shop, 'log', '-1', '--format=%s', 'origin/vibem/run-later')).out).toBe('pushed mid-session');
    expect((await git(shop, 'log', '-1', '--format=%s', 'origin/main')).out).toBe('main moved');
    expect((await git(shop, 'pull', '-q', '--ff-only', 'origin', 'main')).code).toBe(0);
    // A repo the project got after the token was issued.
    await seeder.createRepo({ name: 'shop-docs' });
    await seeder.seedFiles({ repo: 'shop-docs', files: [{ path: 'a.md', content: 'a\n' }], message: 'docs' });
    repoRows['p-shop']!.push({
      name: 'docs',
      remote: `${upUrl}/shop-docs.git`,
      credential: null,
      provider_access: true,
    });
    expect((await git(tmp, 'clone', '-q', url('shop/docs'), 'docs')).code).toBe(0);
    // Each fetch is audited without secrets.
    expect(audited).toContainEqual({ run_id: OWN_RUN, project: 'shop', repo: 'docs', scope: 'project' });
    expect(JSON.stringify(audited)).not.toContain(token);
  });

  it("a generic remote's own vault credential is used upstream, never handed to the run (VM-804)", async () => {
    const { username, token } = proxy.issue(OWN_RUN);
    const clone = await git(tmp, 'clone', '-q', `http://${username}:${token}@${base}/ext.git`, 'ext');
    expect(clone).toMatchObject({ code: 0 });
    expect((await git(join(tmp, 'ext'), 'log', '--format=%s')).out).toBe('seed');
    // Without the vault credential the upstream refuses: a plain status, no credential prompt.
    repoRows['p-shop']![1]!.credential = 'MISSING';
    const refused = await git(tmp, 'clone', '-q', `http://${username}:${token}@${base}/ext.git`, 'ext2');
    expect(refused.code).not.toBe(0);
  });

  it("the global controller's token reads every project's repos; a project token does not (VM-804)", async () => {
    const global = proxy.issue(GLOBAL_RUN, 'all');
    const own = proxy.issue(OWN_RUN);
    const url = (t: { username: string; token: string }, repo: string) =>
      `http://${t.username}:${t.token}@${base}/${repo}.git`;
    const cloned = await git(tmp, 'clone', '-q', url(global, 'other/workspace'), 'other');
    expect(cloned).toMatchObject({ code: 0 });
    expect((await git(join(tmp, 'other'), 'log', '--format=%s')).out).toBe('seed');
    expect((await git(join(tmp, 'other'), 'fetch', '-q', 'origin')).code).toBe(0);
    expect((await git(tmp, 'clone', '-q', url(global, 'shop/workspace'), 'shop')).code).toBe(0);
    const denied = await git(tmp, 'clone', '-q', url(own, 'other/workspace'), 'denied');
    expect(denied.code).not.toBe(0);
    expect(denied.out).toMatch(/not found|404/i);
    // Read-only for the global controller too.
    const other = join(tmp, 'other');
    await git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    expect((await git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/x')).code).not.toBe(0);
  });

  describe('agent pushes of the own run branch (VM-806)', () => {
    const BRANCH = `vibem/run-${OWN_RUN}`;
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    async function session() {
      const t = proxy.issue(OWN_RUN, 'project', { branch: BRANCH });
      const url = `http://${t.username}:${t.token}@${base}/workspace.git`;
      const dir = join(tmp, `s-${Math.random().toString(36).slice(2)}`);
      expect((await git(tmp, 'clone', '-q', url, dir)).code).toBe(0);
      await git(dir, 'checkout', '-q', '-b', BRANCH);
      const commit = async (file: string, content: string | Buffer, msg = file) => {
        await writeFile(join(dir, file), content);
        await git(dir, 'add', file);
        return git(dir, ...id, 'commit', '-q', '-m', msg);
      };
      return { t, url, dir, commit };
    }
    const upstreamLog = async (ref: string) => {
      const bare = seeder.repoDir('shop-code');
      return git(bare, 'log', '-1', '--format=%s', ref);
    };

    it('pushes the own branch (create, then fast-forward); another run sees it at once; audited', async () => {
      const { dir, commit } = await session();
      await commit('a.txt', 'a\n', 'first push');
      const first = await git(dir, 'push', '-q', 'origin', 'HEAD');
      expect(first, first.out).toMatchObject({ code: 0 });
      expect((await upstreamLog(BRANCH)).out).toBe('first push');
      await commit('b.txt', 'b\n', 'second push');
      expect((await git(dir, 'push', '-q', 'origin', 'HEAD')).code).toBe(0);
      expect((await upstreamLog(BRANCH)).out).toBe('second push');
      // Another session of the project fetches it right away.
      const other = proxy.issue('01RUN0000000000000000000002');
      const seen = join(tmp, 'seen');
      expect((await git(tmp, 'clone', '-q', `http://x:${other.token}@${base}/workspace.git`, seen)).code).toBe(0);
      expect((await git(seen, 'log', '-1', '--format=%s', `origin/${BRANCH}`)).out).toBe('second push');
      expect(pushes.map((p) => [p.repo, p.result, p.updates[0]!.ref])).toEqual([
        ['workspace', 'ok', `refs/heads/${BRANCH}`],
        ['workspace', 'ok', `refs/heads/${BRANCH}`],
      ]);
      expect(pushes[0]!.updates[0]!.old).toBe('0'.repeat(40));
    });

    it('refuses main, other branches, tags, force pushes and deletions with a clear message', async () => {
      const { dir, commit } = await session();
      await commit('a.txt', 'a\n');
      const main = await git(dir, 'push', 'origin', 'HEAD:main');
      expect(main.code).not.toBe(0);
      expect(main.out).toMatch(/main changes only through the platform merge/);
      const other = await git(dir, 'push', 'origin', 'HEAD:refs/heads/vibem/run-SOMEONEELSE');
      expect(other.code).not.toBe(0);
      expect(other.out).toMatch(/only refs\/heads\/vibem\/run-.* can be pushed/);
      await git(dir, 'tag', 'v1');
      const tag = await git(dir, 'push', 'origin', 'v1');
      expect(tag.code).not.toBe(0);
      expect(tag.out).toMatch(/tags are not pushed by runs/);
      expect((await upstreamLog('main')).out).toBe('seed');
      // Force: push, rewrite, force-push.
      expect((await git(dir, 'push', '-q', 'origin', 'HEAD')).code).toBe(0);
      await git(dir, ...id, 'commit', '-q', '--amend', '-m', 'rewritten');
      const force = await git(dir, 'push', '--force', 'origin', 'HEAD');
      expect(force.code).not.toBe(0);
      expect(force.out).toMatch(/non-fast-forward: force pushes are not allowed/);
      const del = await git(dir, 'push', 'origin', `:${BRANCH}`);
      expect(del.code).not.toBe(0);
      expect(del.out).toMatch(/deleting your run branch is not allowed/);
      expect((await upstreamLog(BRANCH)).out).toBe('a.txt');
      expect(pushes.filter((p) => p.result === 'refused')).toHaveLength(5);
    });

    it('refuses a blob over the limit and a secret, naming the file and the rule', async () => {
      pushLimits.blob = 4096;
      const { dir, commit } = await session();
      await git(dir, 'checkout', '-q', '-b', 'tmp');
      await git(dir, 'checkout', '-q', BRANCH);
      await commit('core.1234', Buffer.alloc(10_000, 7), 'core dump');
      const big = await git(dir, 'push', 'origin', 'HEAD');
      expect(big.code).not.toBe(0);
      expect(big.out).toMatch(/core\.1234: .* over the blob limit .*git\.push_max_blob_mb/);
      await git(dir, 'reset', '-q', '--hard', 'HEAD~1');
      await mkdir(join(dir, 'conf'), { recursive: true });
      await commit('conf/app.env', `GH=ghp_${'a1B2'.repeat(9)}\n`, 'token');
      const secret = await git(dir, 'push', 'origin', 'HEAD');
      expect(secret.code).not.toBe(0);
      expect(secret.out).toMatch(/conf\/app\.env: looks like a secret \(rule github-token\)/);
      expect((await upstreamLog(BRANCH)).code).not.toBe(0); // nothing reached the upstream
    });

    it('takes a push git sends chunked (over http.postBuffer) and a gzip one; over the limit names it (VM-2867)', async () => {
      const { dir, commit } = await session();
      for (let i = 0; i < 3; i++) await commit(`noise-${i}.bin`, randomBytes(900_000), `noise ${i}`);
      const large = await git(dir, 'push', '-q', 'origin', 'HEAD');
      expect(large, large.out).toMatchObject({ code: 0 });
      expect((await upstreamLog(BRANCH)).out).toBe('noise 2');
      expect(pushes.at(-1)).toMatchObject({ result: 'ok' });
      expect(pushes.at(-1)!.bytes).toBeGreaterThan(2_700_000);
      // A gzip request: checked as the inflated one, by its inflated size.
      const { token } = proxy.issue(OWN_RUN, 'project', { branch: BRANCH });
      const line = `${'0'.repeat(40)} ${'1'.repeat(40)} refs/heads/main\0report-status\n`;
      const send = (rest: Buffer) =>
        front!.inject({
          method: 'POST',
          url: '/git-proxy/shop-code.git/git-receive-pack',
          headers: {
            authorization: `Basic ${Buffer.from(`x:${token}`).toString('base64')}`,
            'content-type': 'application/x-git-receive-pack-request',
            'content-encoding': 'gzip',
          },
          payload: gzipSync(
            Buffer.concat([Buffer.from(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`), rest]),
          ),
        });
      expect((await send(Buffer.alloc(0))).body).toMatch(/main changes only through the platform merge/);
      const over = await send(Buffer.concat([Buffer.from('PACK'), Buffer.alloc(pushLimits.total)]));
      expect(over.body).toMatch(/ng refs\/heads\/main .*over the limit of 8 MiB \(git\.push_max_mb\)/);
    });

    it('a push far over the limit ends at once: git shows the reason, or HTTP 413 where it is cut off (VM-2958)', async () => {
      const { dir, commit } = await session();
      // Random files have no deltas and do not compress: looking for them took git seconds of CPU per push (VM-3186).
      await git(dir, 'config', 'pack.window', '0');
      await git(dir, 'config', 'core.compression', '0');
      for (let i = 0; i < 12; i++) await commit(`noise-${i}.bin`, randomBytes(900_000), `noise ${i}`);
      pushLimits.total = 4 << 20;
      const read = await git(dir, 'push', 'origin', 'HEAD');
      expect(read.code).not.toBe(0);
      expect(read.out).toMatch(/\[remote rejected\].*over the limit of 4 MiB \(git\.push_max_mb\)/);
      pushLimits.total = 1 << 20; // more than four times the limit is left: not read to its end
      const cut = await git(dir, 'push', 'origin', 'HEAD');
      expect(cut.code).not.toBe(0);
      expect(cut.out).toMatch(/RPC failed/);
      const refused = pushes.filter((p) => p.result === 'refused');
      expect(refused.map((p) => p.reason)).toEqual([
        expect.stringContaining('over the limit of 4 MiB'),
        expect.stringContaining('over the limit of 1 MiB'),
      ]);
      expect((await upstreamLog(BRANCH)).code).not.toBe(0);
    });

    it('with push.negotiate a push leaves out what the upstream has although its branch moved on (VM-2959)', async () => {
      const seed = (n: number) =>
        seeder.seedFiles({
          repo: 'shop-code',
          files: [{ path: 'large.txt', content: randomBytes(200_000).toString('hex') }],
          message: `upstream ${n}`,
        });
      await seed(1);
      const { dir, commit } = await session();
      await seed(2); // the commit the session started from is no branch's tip any more
      await commit('a.txt', 'a\n', 'small');
      const push = await git(dir, '-c', 'push.negotiate=true', 'push', '-q', 'origin', 'HEAD');
      expect(push).toEqual({ code: 0, out: '' });
      expect((await upstreamLog(BRANCH)).out).toBe('small');
      expect(pushes.at(-1)).toMatchObject({ result: 'ok' });
      expect(pushes.at(-1)!.bytes).toBeLessThan(5000);
    });

    it('a key filled into a template the upstream has is refused: git sends full objects, no thin deltas (VM-1271)', async () => {
      const { dir, commit } = await session();
      await mkdir(join(dir, 'deploy'), { recursive: true });
      const settings = Array.from(
        { length: 60 },
        (_, i) => `SETTING_${i}=value number ${i} of the deploy configuration`,
      );
      const file = (key: string) =>
        [
          ...settings.slice(0, 30),
          'DEPLOY_KEY="-----BEGIN OPENSSH PRIVATE KEY-----',
          key,
          '-----END OPENSSH PRIVATE KEY-----"',
          ...settings.slice(30),
        ].join('\n') + '\n';
      await commit('deploy/.env.deploy', file('PASTE THE DEPLOY KEY HERE'), 'template');
      expect((await git(dir, 'push', '-q', 'origin', 'HEAD')).code).toBe(0);
      // An ordinary change of a file the upstream has (git would send it as a thin delta) still goes through.
      await commit('deploy/.env.deploy', file('PASTE THE DEPLOY KEY HERE (ed25519)'), 'hint');
      const ordinary = await git(dir, 'push', '-q', 'origin', 'HEAD');
      expect(ordinary, ordinary.out).toMatchObject({ code: 0 });
      expect((await upstreamLog(BRANCH)).out).toBe('hint');
      const body = Array.from(
        { length: 6 },
        (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW${i}`,
      ).join('\n');
      await commit('deploy/.env.deploy', file(body), 'fill in the key');
      const secret = await git(dir, 'push', 'origin', 'HEAD');
      expect(secret.code).not.toBe(0);
      expect(secret.out).toMatch(/deploy\/\.env\.deploy: looks like a secret \(rule private-key\)/);
      expect((await upstreamLog(BRANCH)).out).toBe('hint'); // nothing reached the upstream
    });

    it('a read-only token, a run denied git.push_own, a read-only repo and another project get no push', async () => {
      const ro = proxy.issue('01RUN0000000000000000000002');
      const { dir, commit } = await session();
      await commit('a.txt', 'a\n');
      const roPush = await git(dir, 'push', `http://x:${ro.token}@${base}/workspace.git`, `HEAD:${BRANCH}`);
      expect(roPush.code).not.toBe(0);
      expect(roPush.out).toMatch(/403/);
      noPushRuns.add(OWN_RUN);
      try {
        expect((await git(dir, 'push', 'origin', 'HEAD')).code).not.toBe(0);
      } finally {
        noPushRuns.delete(OWN_RUN);
      }
      const g = proxy.issue(GLOBAL_RUN, 'all', { branch: BRANCH });
      const foreign = await git(dir, 'push', `http://x:${g.token}@${base}/other/workspace.git`, `HEAD:${BRANCH}`);
      expect(foreign.code).not.toBe(0);
      expect(foreign.out).toMatch(/404|not found/i);
      repoRows['p-shop']![0]!.readonly = true;
      const t = proxy.issue(OWN_RUN, 'project', { branch: BRANCH });
      const readonly = await git(dir, 'push', `http://x:${t.token}@${base}/workspace.git`, `HEAD:${BRANCH}`);
      expect(readonly.code).not.toBe(0);
      expect(pushes).toEqual([]);
    });
  });
});

describe('SSH remotes: the repo key or the deploy key (VM-833)', () => {
  const rows = [
    { name: 'own', remote: 'git@git.example.com:o/own.git', credential: 'OWN_KEY', provider_access: false },
    { name: 'deploy', remote: 'ssh://git@git.example.com/o/deploy.git', credential: null, provider_access: false },
    { name: 'gone', remote: 'git@git.example.com:o/gone.git', credential: 'GONE', provider_access: false },
  ];
  const upstreamOf = (vault?: { reveal(name: string): string }) =>
    projectReadProxyUpstream(
      {
        runs: { get: () => ({ project_id: 'p1' }) },
        projects: { get: () => ({ id: 'p1', slug: 'shop' }), getBySlug: () => undefined },
        repos: { list: () => rows },
      },
      () => ({}),
      vault,
      { key: () => 'DEPLOY-KEY', knownHosts: () => 'git.example.com ssh-ed25519 AAAA' },
    );
  const vault = {
    reveal: (name: string) => {
      if (name === 'OWN_KEY') return 'OWN-PRIVATE-KEY';
      throw new Error(`secret ${name} not found`);
    },
  };
  const target = (repo: string) => ({ runId: OWN_RUN, scope: 'project' as const, repo, write: false });

  it('a repo with its own credential uses that vault key, others the project deploy key', async () => {
    const up = upstreamOf(vault);
    expect((await up.resolve(target('own')))?.ssh).toMatchObject({ key: 'OWN-PRIVATE-KEY' });
    expect((await up.resolve(target('deploy')))?.ssh).toMatchObject({ key: 'DEPLOY-KEY' });
  });

  it('an unreadable key or no vault: not served (404), never the deploy key instead', async () => {
    expect(await upstreamOf(vault).resolve(target('gone'))).toBeUndefined();
    expect(await upstreamOf(undefined).resolve(target('own'))).toBeUndefined();
  });
});

describe('nodeProxyRepos (VM-1355)', () => {
  it("names the provider's http(s) repos the node reaches through the proxy: no own credential, no SSH, safe names", () => {
    const r = (name: string, remote: string, over: { credential?: string; provider_access?: boolean } = {}) => ({
      name,
      remote,
      credential: over.credential ?? null,
      provider_access: over.provider_access ?? true,
    });
    const repos = [
      r('workspace', 'https://github.com/acme/app.git'),
      r('internal', 'https://github.com/acme/app-internal'),
      r('generic', 'https://git.example.com/x.git', { credential: 'X_CRED' }),
      r('foreign', 'https://github.com/other/lib.git', { provider_access: false }),
      r('ssh', 'git@github.com:acme/ssh.git'),
      r('-bad', 'https://github.com/acme/bad.git'),
    ];
    expect(nodeProxyRepos(repos, { gitCredentialExpires: () => true })).toEqual(['workspace', 'internal']);
    // A credential that does not expire (a personal token, Gitea) or a provider that does not say: the node keeps its
    // own copy, as before.
    expect(nodeProxyRepos(repos, { gitCredentialExpires: () => false })).toEqual([]);
    expect(nodeProxyRepos(repos, {})).toEqual([]);
    expect(nodeProxyRepos(repos, undefined)).toEqual([]);
  });
});
