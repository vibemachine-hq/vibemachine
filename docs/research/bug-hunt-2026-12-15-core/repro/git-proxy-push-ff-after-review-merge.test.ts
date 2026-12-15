// VM-1993 (bug hunt 2026-12-15, git): after a per-task merge fast-forwarded merge_to to the run branch (VM-1603) and
// merge_to moved on, a run that fast-forwards to merge_to (git pull / git merge origin/<merge_to>, no own commits) can
// never push its branch again: the proxy's force check (receive-pack.ts checkPush/reaches) looks for the old tip only
// among the pushed commits, and the path new -> ... -> old runs through merge_to's commits the upstream has. A plain
// fast-forward push (and `vibem task review`'s push) is refused "non-fast-forward: force pushes are not allowed".
// Expected: DECISIONS 2026-12-06 (VM-806) "exact for every normal push"; only a real rewrite is refused.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from '../../../../packages/master/node_modules/fastify/fastify.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';
import { BuiltinGitProvider } from '../../../../packages/master/src/git/builtin.js';
import { registerGitHttp } from '../../../../packages/master/src/git/http.js';
import {
  GitReadProxy,
  projectReadProxyUpstream,
  registerGitReadProxy,
  type ProxyPushAudit,
} from '../../../../packages/master/src/git/read-proxy.js';
import { gitPushAncestry } from '../../../../packages/master/src/git/push-ancestry.js';
import { recordProxyPush, type PushedRuns } from '../../../../packages/master/src/runs/git-status.js';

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
        // The upstream ancestry check app.ts wires since the fix (VM-1999; regression test:
        // packages/master/src/git/read-proxy-ff.test.ts).
        ancestry: gitPushAncestry({ dir: join(tmp, 'ancestry') }),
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

describe('git proxy push after a per-task merge fast-forwarded merge_to', () => {
  it('accepts a fast-forward of the run branch whose history passes through merge_to', async () => {
    const t = proxy.issue(RUN, 'project', { branch: BRANCH });
    const dir = join(tmp, 'session');
    expect((await git(tmp, 'clone', '-q', `http://${t.username}:${t.token}@${base}/workspace.git`, dir)).code).toBe(0);
    await git(dir, 'checkout', '-q', '-b', BRANCH);
    const id = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
    await writeFile(join(dir, 'a.txt'), 'task A\n');
    await git(dir, 'add', 'a.txt');
    await git(dir, ...id, 'commit', '-q', '-m', 'task A');
    expect((await git(dir, 'push', '-q', 'origin', 'HEAD')).code).toBe(0);
    const s1 = (await git(dir, 'rev-parse', 'HEAD')).out;

    // The per-task merge of task A fast-forwards main to S1 (builtin mergeBranch: update-ref), then another run's
    // task lands on main on top of it.
    const bare = seeder.repoDir('shop-code');
    expect((await git(bare, 'update-ref', 'refs/heads/main', s1)).code).toBe(0);
    const other = join(tmp, 'other');
    await git(tmp, 'clone', '-q', bare, other);
    await writeFile(join(other, 'o.txt'), 'other task\n');
    await git(other, 'add', 'o.txt');
    await git(other, ...id, 'commit', '-q', '-m', 'other run task');
    expect((await git(other, 'push', '-q', 'origin', 'HEAD:main')).code).toBe(0);

    // The run starts task B from the latest main (a fast-forward: it has no commits of its own since S1) ...
    await git(dir, 'fetch', '-q', 'origin');
    expect((await git(dir, 'merge', '-q', '--ff-only', 'origin/main')).code).toBe(0);
    await writeFile(join(dir, 'b.txt'), 'task B\n');
    await git(dir, 'add', 'b.txt');
    await git(dir, ...id, 'commit', '-q', '-m', 'task B');
    const s2 = (await git(dir, 'rev-parse', 'HEAD')).out;
    // ... S2 descends from S1 (the remote run branch): a plain fast-forward, nothing rewritten.
    expect((await git(dir, 'merge-base', '--is-ancestor', s1, s2)).code).toBe(0);

    const push = await git(dir, 'push', 'origin', 'HEAD');
    expect({ code: push.code, refused: /non-fast-forward/.test(push.out) }).toEqual({ code: 0, refused: false });
    expect((await git(bare, 'rev-parse', `refs/heads/${BRANCH}`)).out).toBe(s2);
  });
});
