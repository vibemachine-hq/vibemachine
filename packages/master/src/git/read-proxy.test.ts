// Read-only git proxy (tasks VM-236, VM-804): real `git` clones and fetches a run's repos through the proxy from a real
// smart HTTP upstream (the built-in provider's git server standing in for Gitea): its project's repos with all branches
// (also ones pushed after the token was issued), every project's for the global controller; other projects' repos,
// pushes and revoked tokens fail.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy, type ReadProxyAccess } from './read-proxy.js';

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
let seeder: BuiltinGitProvider;
let upUrl: string;

/** Two projects on one upstream: `shop` (the runs' own) and `other`; `ext` is a generic remote with a vault credential. */
type Row = { name: string; remote: string; credential: string | null; provider_access: boolean };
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
});
