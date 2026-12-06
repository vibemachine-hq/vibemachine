// Read-only git proxy (task VM-236): real `git` clones and fetches a run's repo through the proxy from a real smart
// HTTP upstream (the built-in provider's git server standing in for Gitea); other repos, pushes and revoked tokens fail.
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
import { GitReadProxy, registerGitReadProxy } from './read-proxy.js';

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

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-read-proxy-'));
  const root = join(tmp, 'git');
  const seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
  for (const name of ['shop-code', 'other-code']) {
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
  const upPort = up.port;
  proxy = new GitReadProxy();
  const fr = await listenFresh(() => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      {
        cloneUrl: async (repo) => `http://127.0.0.1:${upPort}/git/${repo}.git`,
        authorization: async () => `Basic ${Buffer.from(`owner:${UPSTREAM_SECRET}`).toString('base64')}`,
      },
      (runId) => !deniedRuns.has(runId),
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
    const { username, token } = proxy.issue(runId, ['shop-code']);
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

  it('a run token clones and fetches its own repo only; push is refused; a revoked token stops working', async () => {
    const { username, token } = proxy.issue('01RUN0000000000000000000001', ['shop-code']);
    const url = (repo: string, secret = token) => `http://${username}:${secret}@${base}/${repo}.git`;
    const clone = await git(tmp, 'clone', '-q', url('shop-code'), 'shop');
    expect(clone).toMatchObject({ code: 0 });
    expect((await git(join(tmp, 'shop'), 'log', '--format=%s')).out).toBe('seed');
    expect((await git(join(tmp, 'shop'), 'fetch', '-q', 'origin')).code).toBe(0);
    // Another repo of the same upstream: not found for this token.
    const other = await git(tmp, 'clone', '-q', url('other-code'), 'other');
    expect(other.code).not.toBe(0);
    expect(other.out).toMatch(/not found|404/i);
    // Pushing through the proxy is refused (runs push through their node).
    const shop = join(tmp, 'shop');
    await git(shop, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
    const push = await git(shop, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    expect(push.code).not.toBe(0);
    expect(push.out).toMatch(/403|read-only/i);
    // A wrong token and a revoked one get 401.
    expect((await git(tmp, 'clone', '-q', url('shop-code', 'vgr_wrong'), 'x1')).code).not.toBe(0);
    proxy.revoke('01RUN0000000000000000000001');
    const revoked = await git(shop, 'fetch', '-q', 'origin');
    expect(revoked.code).not.toBe(0);
    expect(revoked.out).toMatch(/401|Authentication failed|could not read Username/i);
  });

  it('a new token for the run replaces its earlier one; paths outside the protocol are refused', async () => {
    const first = proxy.issue('01RUN0000000000000000000002', ['shop-code']);
    const second = proxy.issue('01RUN0000000000000000000002', ['shop-code']);
    expect(proxy.access(first.token)).toBeUndefined();
    expect(proxy.access(second.token)?.repos.has('shop-code')).toBe(true);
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
});
