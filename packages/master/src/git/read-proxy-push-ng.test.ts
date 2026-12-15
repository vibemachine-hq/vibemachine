// VM-1996 (bug hunt 2026-12-15 VM-1993, finding G2): a push through the master's git proxy that the upstream REFUSES per ref (`ng` in
// receive-pack's report-status: a declining pre-receive hook, GitHub push protection or a ruleset, a stale old value)
// still answers HTTP 200, and the proxy audits it `result: ok`: recordProxyPush moves run.pushed to a sha the upstream
// lacks and app.ts publishes `run.agent_push` "agent push ok" (which fires `run_pushed` follow-ups). Expected
// (read-proxy.ts PushSender doc, git-status.ts recordProxyPush: "a push ... the upstream took"): only an accepted ref
// counts as ok; run.pushed shows what the remote has (VM-944).
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../test/ports.js';
import { BuiltinGitProvider } from './builtin.js';
import { registerGitHttp } from './http.js';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy, type ProxyPushAudit } from './read-proxy.js';
import { recordProxyPush, type PushedRuns } from '../runs/git-status.js';

const exec = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = async (cwd: string, ...args: string[]) => {
  try {
    const { stdout } = await exec('git', ['-C', cwd, ...args], { env: gitEnv });
    return { code: 0, out: stdout.trim() };
  } catch (err) {
    const e = err as { code?: number; stderr?: string };
    return { code: e.code ?? 1, out: e.stderr ?? '' };
  }
};
const UPSTREAM_SECRET = 'vbm_upstream-owner-secret'; // secret-scan: allow (fake)
const RUN = '01RUN0000000000000000000001';
const BRANCH = `vibem/run-${RUN}`;

let tmp: string;
let upstream: FastifyInstance | undefined;
let front: FastifyInstance | undefined;
let proxy: GitReadProxy;
let base: string;
let seeder: BuiltinGitProvider;
let audits: ProxyPushAudit[];
/** The run as recordProxyPush sees it (the runs repository's shape, VM-944). */
let runRow: { id: string; pushed: Record<string, { branch: string; sha: string; at: string; by: string }> | null };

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

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-proxy-ng-'));
  const root = join(tmp, 'git');
  seeder = new BuiltinGitProvider({ root, baseUrl: 'http://127.0.0.1/' });
  await seeder.createRepo({ name: 'shop-code' });
  await seeder.seedFiles({ repo: 'shop-code', files: [{ path: 'README.md', content: '# shop\n' }], message: 'seed' });
  const up = await listenFresh((p) => {
    const app = Fastify();
    const provider = new BuiltinGitProvider({ root, baseUrl: `http://127.0.0.1:${p}/` });
    registerGitHttp(app, provider, (s) => (s === UPSTREAM_SECRET ? { kind: 'owner' } : undefined));
    return app;
  });
  upstream = up.app;
  const remote = `http://127.0.0.1:${up.port}/git/shop-code.git`;
  audits = [];
  runRow = { id: RUN, pushed: null };
  const runs: PushedRuns = {
    get: (id) => (id === RUN ? (runRow as never) : undefined),
    update: (_id, patch) => Object.assign(runRow, patch),
  };
  proxy = new GitReadProxy();
  const fr = await listenFresh(() => {
    const app = Fastify();
    registerGitReadProxy(
      app,
      proxy,
      projectReadProxyUpstream(
        {
          runs: { get: (id) => (id === RUN ? { project_id: 'p-shop' } : undefined) },
          projects: {
            get: (id) => (id === 'p-shop' ? { id, slug: 'shop' } : undefined),
            getBySlug: (slug) => (slug === 'shop' ? { id: 'p-shop', slug } : undefined),
          },
          repos: { list: () => [{ name: 'workspace', remote, credential: null, provider_access: true }] },
        },
        () => ({ gitCredential: async () => ({ username: 'owner', password: UPSTREAM_SECRET }) }),
      ),
      undefined,
      undefined,
      {
        mayPush: () => true,
        limits: () => ({ maxBlobBytes: 1 << 20, maxBytes: 8 << 20 }),
        // As app.ts wires it: the audit, then the run's pushed tip (VM-944).
        onPush: (a) => {
          audits.push(a);
          recordProxyPush(runs, a, new Date().toISOString());
        },
      },
    );
    return app;
  });
  front = fr.app;
  base = `127.0.0.1:${fr.port}/git-proxy`;
});

afterEach(async () => {
  await front?.close();
  await upstream?.close();
  front = undefined;
  upstream = undefined;
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe('git proxy push the upstream refuses per ref', () => {
  it('is not audited ok and does not move run.pushed', async () => {
    const t = proxy.issue(RUN, 'project', { branch: BRANCH });
    const dir = join(tmp, 'session');
    expect((await git(tmp, 'clone', '-q', `http://${t.username}:${t.token}@${base}/workspace.git`, dir)).code).toBe(0);
    await git(dir, 'checkout', '-q', '-b', BRANCH);
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    await writeFile(join(dir, 'a.txt'), 'a\n');
    await git(dir, 'add', 'a.txt');
    await git(dir, ...id, 'commit', '-q', '-m', 'first');
    expect((await git(dir, 'push', '-q', 'origin', 'HEAD')).code).toBe(0);
    const first = (await git(dir, 'rev-parse', 'HEAD')).out;
    expect(runRow.pushed?.workspace?.sha).toBe(first);

    // The upstream now declines the ref (a stand-in for GitHub push protection / a ruleset / a Gitea hook).
    const hook = join(seeder.repoDir('shop-code'), 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\necho "GH013: Repository rule violations found" >&2\nexit 1\n');
    await chmod(hook, 0o755);
    await writeFile(join(dir, 'b.txt'), 'b\n');
    await git(dir, 'add', 'b.txt');
    await git(dir, ...id, 'commit', '-q', '-m', 'second');
    const second = (await git(dir, 'rev-parse', 'HEAD')).out;
    const push = await git(dir, 'push', 'origin', 'HEAD');
    // git itself sees the refusal, and the upstream still has the first commit.
    expect(push.code).not.toBe(0);
    expect(push.out).toMatch(/pre-receive hook declined/);
    expect((await git(seeder.repoDir('shop-code'), 'rev-parse', `refs/heads/${BRANCH}`)).out).toBe(first);

    // Correct: the audit does not say ok, and the run's pushed tip stays at what the remote has.
    expect({
      audit_ok: audits.at(-1)?.result === 'ok',
      pushed: runRow.pushed?.workspace?.sha === second ? 'second (not on the remote)' : 'first',
    }).toEqual({ audit_ok: false, pushed: 'first' });
    expect(audits.at(-1)).toMatchObject({ result: 'refused', updates: [{ ref: `refs/heads/${BRANCH}`, new: second }] });
    expect(audits.at(-1)?.reason).toMatch(/^the upstream refused the push \(.*pre-receive hook declined/);
  });
});
