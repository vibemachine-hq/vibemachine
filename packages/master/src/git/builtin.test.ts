// Built-in git hosting (task 322): bare repos on the master, served over smart HTTP with VibeMachine credentials.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXAMPLE_RUN_ID } from '@vibem/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { runGitTokenNames } from '../runs/dispatch.js';
import { loadEnv } from '../env.js';
import { BuiltinGitProvider } from './builtin.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-builtin-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: gitEnv }).trim();
/** A push to the branch of the n-th run (a real run id: others are no run branch, VM-2932). */
const runRef = (n: string) => `HEAD:refs/heads/vibem/run-${EXAMPLE_RUN_ID.slice(0, -1)}${n}`;

describe('BuiltinGitProvider (task 322)', () => {
  it('creates repos, commits files without a worktree, merges, protects and issues scoped tokens', async () => {
    const p = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100/' });
    expect(await p.check()).toMatchObject({ kind: 'builtin', ok: true });
    const repo = await p.createRepo({ name: 'shop-workspace', description: 'Shop' });
    expect(repo).toMatchObject({
      cloneUrl: 'http://master:3100/git/shop-workspace.git',
      empty: true,
      defaultBranch: 'main',
    });
    await expect(p.createRepo({ name: 'shop-workspace' })).rejects.toMatchObject({ code: 'exists' });
    await p.seedFiles({ repo: 'shop-workspace', files: [{ path: 'README.md', content: '# Shop\n' }], message: 'seed' });
    const again = await p.commitFiles({
      repo: 'shop-workspace',
      files: [{ path: 'README.md', content: '# Shop\n' }],
      message: 'x',
    });
    expect(again).toEqual({ commit: null, changed: [] });
    const two = await p.commitFiles({
      repo: 'shop-workspace',
      files: [
        { path: 'README.md', content: '# Shop\n' },
        { path: 'docs/a.md', content: 'a\n' },
      ],
      message: 'docs',
    });
    expect(two.changed).toEqual(['docs/a.md']);
    const dir = p.repoDir('shop-workspace');
    expect(git(dir, 'show', 'main:docs/a.md')).toBe('a');
    expect(git(dir, 'log', '--format=%s|%an', 'main')).toBe('docs|VibeMachine agent\nseed|VibeMachine agent');
    // The project's identity (VM-1337) is author and committer.
    await p.commitFiles({
      repo: 'shop-workspace',
      files: [{ path: 'docs/b.md', content: 'b\n' }],
      message: 'own',
      author: { name: 'Shop Bot', email: 'bot@shop.example' },
    });
    expect(git(dir, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'main')).toBe(
      'Shop Bot <bot@shop.example>|Shop Bot <bot@shop.example>',
    );
    await expect(
      p.commitFiles({ repo: 'shop-workspace', files: [{ path: '../x', content: '' }], message: 'x' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    // Reading one file of a branch (task VM-24): content and blob sha; missing file, branch or repo → null.
    const file = await p.readFile({ repo: 'shop-workspace', path: 'docs/a.md', branch: 'main' });
    expect(file).toEqual({ content: 'a\n', sha: git(dir, 'rev-parse', 'main:docs/a.md') });
    expect(await p.readFile({ repo: 'shop-workspace', path: 'docs/none.md' })).toBeNull();
    expect(await p.readFile({ repo: 'shop-workspace', path: 'docs' })).toBeNull();
    expect(await p.readFile({ repo: 'shop-workspace', path: 'README.md', branch: 'nope' })).toBeNull();
    expect(await p.readFile({ repo: 'no-such-repo', path: 'README.md' })).toBeNull();
    await expect(p.readFile({ repo: 'shop-workspace', path: '../x' })).rejects.toMatchObject({ code: 'invalid' });

    // Merges in the bare repo: fast-forward, merge commit, conflict, up to date; merged branch cleanup.
    git(dir, 'branch', 'vibem/run-1', 'main');
    git(dir, 'branch', 'side', 'main');
    await p.commitFiles({ repo: 'shop-workspace', files: [{ path: 'c.txt', content: 'c\n' }], message: 'c' });
    await p.commitFiles({
      repo: 'shop-workspace',
      files: [{ path: 'b.txt', content: 'b\n' }],
      message: 'b',
      branch: 'vibem/run-1',
    });
    expect(
      await p.mergeBranch({ repo: 'shop-workspace', head: 'vibem/run-1', base: 'main', title: 'm', deleteHead: true }),
    ).toMatchObject({ status: 'merged' });
    expect(git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')).toBe('main\nside');
    expect(git(dir, 'show', 'main:b.txt')).toBe('b');
    await p.commitFiles({
      repo: 'shop-workspace',
      files: [{ path: 'b.txt', content: 'side\n' }],
      message: 's',
      branch: 'side',
    });
    await p.commitFiles({ repo: 'shop-workspace', files: [{ path: 'b.txt', content: 'main\n' }], message: 'm' });
    expect(await p.mergeBranch({ repo: 'shop-workspace', head: 'side', base: 'main', title: 'm' })).toMatchObject({
      status: 'conflict',
    });
    expect(await p.mergeBranch({ repo: 'shop-workspace', head: 'nope', base: 'main', title: 'm' })).toMatchObject({
      status: 'missing',
    });
    // A base branch that does not exist yet (VM-69) is created at the head.
    const sideTip = git(dir, 'rev-parse', 'side');
    expect(
      await p.mergeBranch({ repo: 'shop-workspace', head: 'side', base: 'release', title: 'm', deleteHead: false }),
    ).toEqual({ status: 'fast_forward', sha: sideTip });
    expect(git(dir, 'rev-parse', 'release')).toBe(sideTip);
    git(dir, 'branch', '-D', 'release');
    expect(await p.deleteMergedBranch({ repo: 'shop-workspace', branch: 'side', base: 'main' })).toBe('not_merged');

    const read = await p.issueScopedToken({
      principal: 'shop',
      repos: [{ name: 'shop-workspace', access: 'write' }],
      tokenName: 'r',
      scope: 'read',
    });
    const push = await p.issueScopedToken({
      principal: 'shop',
      repos: [{ name: 'shop-workspace', access: 'write' }],
      tokenName: 'w',
    });
    expect(read.username).toBe('vibem-shop');
    expect((await p.tokenAccess(read.token))?.can('shop-workspace', 'write')).toBe(false);
    expect((await p.tokenAccess(read.token))?.can('shop-workspace', 'read')).toBe(true);
    expect((await p.tokenAccess(push.token))?.can('shop-workspace', 'write')).toBe(true);
    expect((await p.tokenAccess(push.token))?.can('other-workspace', 'read')).toBe(false);
    await p.revokeScopedTokens('shop', ['r']);
    expect(await p.tokenAccess(read.token)).toBeUndefined();
    // Persisted: a new provider instance (master restart) still knows the push token.
    const restarted = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100' });
    expect((await restarted.tokenAccess(push.token))?.who).toBe('vibem-shop');
    // The machine account as the Repos page sees it (task VM-795): one token left.
    expect(await restarted.machineAccount('shop')).toMatchObject({ username: 'vibem-shop', exists: true, tokens: 1 });
    expect(await restarted.revokePrincipal('shop')).toBe(true);
    expect(await restarted.machineAccount('shop')).toMatchObject({ exists: false, tokens: 0, createdAt: null });
    expect(await restarted.tokenAccess(push.token)).toBeUndefined();
    expect(await p.deleteRepo('shop-workspace')).toBe(true);
    expect(await p.getRepo('shop-workspace')).toBeNull();
  });
});

describe('BuiltinGitProvider: merging a tested commit after the branch moved on (VM-1405)', () => {
  it('lists the newest first-parent commits and merges exactly the given commit, not the tip', async () => {
    const p = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100/' });
    await p.createRepo({ name: 'app' });
    await p.seedFiles({ repo: 'app', files: [{ path: 'README.md', content: '# App\n' }], message: 'seed' });
    const dir = p.repoDir('app');
    git(dir, 'branch', 'develop', 'main');
    await p.commitFiles({ repo: 'app', files: [{ path: 'a.txt', content: 'a\n' }], message: 'a', branch: 'develop' });
    const tested = git(dir, 'rev-parse', 'develop');
    await p.commitFiles({ repo: 'app', files: [{ path: 'b.txt', content: 'b\n' }], message: 'b', branch: 'develop' });
    const tip = git(dir, 'rev-parse', 'develop');
    const seed = git(dir, 'rev-parse', 'main');
    expect(p.capabilities.mergeCommit).toBe(true);
    expect(await p.recentCommits('app', 'develop', 10)).toEqual([tip, tested, seed]);
    expect(await p.recentCommits('app', 'develop', 2)).toEqual([tip, tested]);
    expect(await p.recentCommits('app', 'nope', 2)).toBeNull();

    // Fast-forward to the tested commit: main stops there, the untested tip stays on develop only.
    expect(
      await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: tested.slice(0, 12) }),
    ).toEqual({ status: 'fast_forward', sha: tested });
    expect(git(dir, 'rev-parse', 'main')).toBe(tested);
    expect(git(dir, 'rev-parse', 'develop')).toBe(tip);
    expect(await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: tested })).toEqual({
      status: 'up_to_date',
    });
    // A merge commit of the given commit when main has its own.
    await p.commitFiles({ repo: 'app', files: [{ path: 'm.txt', content: 'm\n' }], message: 'm', branch: 'main' });
    const mainTip = git(dir, 'rev-parse', 'main');
    git(dir, 'update-ref', 'refs/heads/main', mainTip);
    const r = await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'Nightly', sha: tested });
    expect(r).toEqual({ status: 'up_to_date' }); // tested is already in main
    expect(
      await p.mergeBranch({
        repo: 'app',
        head: 'develop',
        base: 'main',
        title: 'Nightly',
        sha: tip,
        noFastForward: true,
      }),
    ).toMatchObject({ status: 'merged' });
    expect(git(dir, 'log', '-1', '--format=%P', 'main')).toBe(`${mainTip} ${tip}`);
    expect(
      await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: 'f'.repeat(40) }),
    ).toEqual({
      status: 'missing',
      message: `commit ${'f'.repeat(40)} does not exist`,
    });
    // VM-1788: a commit of another branch (here main's own) is refused, main does not move.
    const before = git(dir, 'rev-parse', 'main');
    expect(await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: mainTip })).toEqual({
      status: 'missing',
      message: `commit ${mainTip} is not on branch develop of app: only a commit of the branch is merged`,
    });
    git(dir, 'branch', 'other', seed);
    await p.commitFiles({ repo: 'app', files: [{ path: 'o.txt', content: 'o\n' }], message: 'o', branch: 'other' });
    const foreign = git(dir, 'rev-parse', 'other');
    expect(await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', sha: foreign })).toMatchObject(
      {
        status: 'missing',
      },
    );
    expect(git(dir, 'rev-parse', 'main')).toBe(before);
  });
});

describe('BuiltinGitProvider pipeline git steps (VM-1359)', () => {
  it('merges with a merge commit on request, tags (annotated or not, never moved) and reports no CI', async () => {
    const p = new BuiltinGitProvider({ root: join(tmp, 'git'), baseUrl: 'http://master:3100/' });
    await p.createRepo({ name: 'app' });
    await p.seedFiles({ repo: 'app', files: [{ path: 'README.md', content: '# App\n' }], message: 'seed' });
    const dir = p.repoDir('app');
    git(dir, 'branch', 'develop', 'main');
    await p.commitFiles({ repo: 'app', files: [{ path: 'f.txt', content: 'f\n' }], message: 'f', branch: 'develop' });
    const base = git(dir, 'rev-parse', 'main');
    const head = git(dir, 'rev-parse', 'develop');
    // Fast-forwardable, yet a merge commit: two parents, the head's tree, the project identity.
    const merged = await p.mergeBranch({
      repo: 'app',
      head: 'develop',
      base: 'main',
      title: 'Release 1',
      noFastForward: true,
      identity: { name: 'Release Bot', email: 'release@example.com' },
    });
    expect(merged).toMatchObject({ status: 'merged' });
    const sha = git(dir, 'rev-parse', 'main');
    expect(git(dir, 'log', '-1', '--format=%P|%s|%an', 'main')).toBe(`${base} ${head}|Release 1|Release Bot`);
    expect(git(dir, 'rev-parse', 'main^{tree}')).toBe(git(dir, 'rev-parse', 'develop^{tree}'));
    expect(
      await p.mergeBranch({ repo: 'app', head: 'develop', base: 'main', title: 'x', noFastForward: true }),
    ).toEqual({ status: 'up_to_date' });

    // Tags: annotated with a message, lightweight without; existing ones are never moved.
    expect(
      await p.createTag({
        repo: 'app',
        name: 'v1.0.0',
        ref: 'main',
        message: 'Release 1.0.0',
        identity: { name: 'Release Bot', email: 'release@example.com' },
      }),
    ).toEqual({ status: 'created', sha });
    expect(git(dir, 'cat-file', '-t', 'v1.0.0')).toBe('tag');
    expect(git(dir, 'for-each-ref', '--format=%(contents:subject)|%(taggername)', 'refs/tags/v1.0.0')).toBe(
      'Release 1.0.0|Release Bot',
    );
    expect(await p.createTag({ repo: 'app', name: 'light', ref: head.slice(0, 10) })).toEqual({
      status: 'created',
      sha: head,
    });
    expect(git(dir, 'cat-file', '-t', 'light')).toBe('commit');
    expect(await p.tagSha('app', 'v1.0.0')).toBe(sha);
    expect(await p.createTag({ repo: 'app', name: 'v1.0.0', ref: 'develop' })).toEqual({ status: 'exists', sha });
    expect(await p.createTag({ repo: 'app', name: 'v2', ref: 'nope' })).toMatchObject({ status: 'missing' });
    expect(await p.createTag({ repo: 'app', name: 'bad..name', ref: 'main' })).toMatchObject({ status: 'missing' });
    expect(await p.createTag({ repo: 'gone', name: 'v1', ref: 'main' })).toMatchObject({ status: 'missing' });

    // No CI on the built-in host: an existing ref has no checks, a missing one is null.
    expect(await p.commitChecks('app', 'v1.0.0')).toEqual({ sha, checks: [] });
    expect(await p.commitChecks('app', 'develop')).toEqual({ sha: head, checks: [] });
    expect(await p.commitChecks('app', 'nope')).toBeNull();
    expect(await p.commitChecks('app', '--all')).toBeNull();
  });
});

/** Async git: the server under test runs in this process, so a sync call would deadlock it. */
const agit = (cwd: string, ...args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => {
    execFile('git', ['-C', cwd, ...args], { env: gitEnv, timeout: 30_000 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout}${stderr}` }),
    );
  });

describe('built-in git over smart HTTP (task 322)', () => {
  it('a project made on the loopback address follows the master to its LAN address at the next start (VM-2906)', async () => {
    const mdb = memoryDb();
    const start = (over: Record<string, string>) =>
      buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(tmp, 'data'), ...over }),
        logger: pino({ level: 'silent' }),
        db: mdb,
        tokens,
      });
    const tokens = new TokenService({ repos: mdb.repos });
    const headers = { authorization: `Bearer ${tokens.create({ scope: 'owner' }).secret}` };
    const remotes = () => mdb.repos.repos.listAll().map((r) => r.remote);
    let app = await start({});
    try {
      const made = await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { name: 'Shop' } });
      expect(made.statusCode).toBe(201);
      expect(remotes()).toEqual(['http://127.0.0.1:3100/git/shop-workspace.git']);
      await app.close();
      app = await start({ VIBEM_RUN_MASTER_URL: 'http://192.0.2.10:3100' });
      expect(remotes()).toEqual(['http://192.0.2.10:3100/git/shop-workspace.git']);
    } finally {
      await app.close();
      mdb.close();
    }
  });

  it('a fresh install hosts project repos; owner and scoped tokens clone/push within their grants; main is protected', async () => {
    // The git base URL names the port, so each attempt builds its own master; EADDRINUSE (another worker took the
    // port between the check and the bind, test session 40) retries on the next free one (VM-730).
    let started: { app: Awaited<ReturnType<typeof buildApp>>; mdb: ReturnType<typeof memoryDb>; owner: string };
    const port = await listenOnTestPort(async (p) => {
      const mdb = memoryDb();
      const tokens = new TokenService({ repos: mdb.repos });
      const secret = tokens.create({ scope: 'owner' }).secret;
      const app = await buildApp({
        env: loadEnv({
          VIBEM_ROLE: 'master',
          VIBEM_DATA_DIR: join(tmp, `data-${p}`),
          VIBEM_GIT_BASE_URL: `http://127.0.0.1:${p}`,
        }),
        logger: pino({ level: 'silent' }),
        db: mdb,
        tokens,
      });
      try {
        await app.listen({ port: p, host: '127.0.0.1' });
      } catch (err) {
        await app.close();
        mdb.close();
        throw err;
      }
      started = { app, mdb, owner: secret };
    });
    const { app, mdb, owner } = started!;
    try {
      expect(app.git.name).toBe('builtin');
      const call = async (method: 'POST' | 'GET', url: string, payload?: object) => {
        const res = await app.inject({
          method,
          url: `/api/v1${url}`,
          headers: { authorization: `Bearer ${owner}` },
          ...(payload ? { payload } : {}),
        });
        return res.json() as Record<string, unknown>;
      };
      const a = (await call('POST', '/projects', { name: 'Alpha' })) as { id: string };
      await call('POST', '/projects', { name: 'Beta' });
      const ws = mdb.repos.repos.list(a.id)[0]!;
      expect(ws.remote).toBe(`http://127.0.0.1:${port}/git/alpha-workspace.git`);

      const url = (token: string, name = 'alpha-workspace') => `http://x:${token}@127.0.0.1:${port}/git/${name}.git`;
      // Anonymous: refused.
      expect((await agit(tmp, 'ls-remote', `http://127.0.0.1:${port}/git/alpha-workspace.git`)).ok).toBe(false);
      // Owner: clone (seeded rules) and push anywhere.
      const work = join(tmp, 'owner');
      expect((await agit(tmp, 'clone', '--quiet', url(owner), work)).ok).toBe(true);
      expect(git(work, 'ls-files')).toContain('.vibemachine/rules.md');

      // Run-scoped tokens of project alpha (as the dispatcher issues them).
      const provider = app.git as BuiltinGitProvider;
      const read = await provider.issueScopedToken({
        principal: 'alpha',
        repos: [{ name: 'alpha-workspace', access: 'write' }],
        tokenName: runGitTokenNames('run1').read,
        scope: 'read',
      });
      const push = await provider.issueScopedToken({
        principal: 'alpha',
        repos: [{ name: 'alpha-workspace', access: 'write' }],
        tokenName: runGitTokenNames('run1').push,
        scope: 'write',
      });
      expect((await agit(tmp, 'ls-remote', url(read.token))).ok).toBe(true);
      expect((await agit(tmp, 'ls-remote', url(push.token, 'beta-workspace'))).ok).toBe(false); // other project
      await agit(
        work,
        '-c',
        'user.name=r',
        '-c',
        'user.email=r@r',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'run work',
      );
      expect((await agit(work, 'push', url(read.token), runRef('1'))).ok).toBe(false); // read-only
      expect((await agit(work, 'push', url(push.token), runRef('1'))).ok).toBe(true);
      // Task 505: a second, overlapping run of the project gets its own push token; neither replaces the other, and
      // ending one run revokes only its own.
      const push2 = await provider.issueScopedToken({
        principal: 'alpha',
        repos: [{ name: 'alpha-workspace', access: 'write' }],
        tokenName: runGitTokenNames('run2').push,
        scope: 'write',
      });
      expect((await agit(work, 'push', url(push.token), runRef('3'))).ok).toBe(true);
      expect((await agit(work, 'push', url(push2.token), runRef('2'))).ok).toBe(true);
      await provider.revokeScopedTokens('alpha', [runGitTokenNames('run2').read, runGitTokenNames('run2').push]);
      expect((await agit(work, 'push', url(push2.token), runRef('4'))).ok).toBe(false);
      expect((await agit(work, 'push', url(push.token), runRef('5'))).ok).toBe(true);
      const denied = await agit(work, 'push', url(push.token), 'HEAD:refs/heads/main');
      expect(denied.ok).toBe(false);
      expect(denied.out).toContain('main is protected');
      expect((await agit(work, 'push', url(owner), 'HEAD:refs/heads/main')).ok).toBe(true);
      expect(git(provider.repoDir('alpha-workspace'), 'rev-parse', 'main')).toBe(git(work, 'rev-parse', 'HEAD'));
      // VM-1128: pushes publish repo.pushed (not for run branches or the refused push) and repo.tagged for new tags.
      const head = git(work, 'rev-parse', 'HEAD');
      git(work, '-c', 'user.name=r', '-c', 'user.email=r@r', 'tag', '-a', '-m', 'release', 'v1');
      expect((await agit(work, 'push', url(owner), 'refs/tags/v1')).ok).toBe(true);
      const events = (type: string) => mdb.repos.events.list({ type, project_id: a.id, order: 'asc' });
      await vi.waitFor(() => expect(events('repo.tagged')).toHaveLength(1), { timeout: 5_000, interval: 50 });
      expect(events('repo.tagged')[0]!.data).toEqual({
        repo_id: ws.id,
        repo: 'workspace',
        tag: 'v1',
        sha: git(work, 'rev-parse', 'v1'),
      });
      expect(events('repo.pushed').map((e) => e.data)).toEqual([
        expect.objectContaining({ repo_id: ws.id, branch: 'main', after: head }),
      ]);
      expect(events('repo.pushed')[0]!.summary).toContain('on the built-in git server');
      // The master's own credential (mirror pushes) reads every repo.
      const self = await provider.gitCredential();
      expect((await agit(tmp, 'ls-remote', url(self!.password, 'beta-workspace'))).ok).toBe(true);
      // Paths outside the repos are 404, dumb http is refused.
      const outside = await app.inject({
        method: 'GET',
        url: '/git/../../etc/passwd',
        headers: { authorization: `Basic ${Buffer.from(`x:${owner}`).toString('base64')}` },
      });
      expect(outside.statusCode).toBe(404);
    } finally {
      await app.close();
      mdb.close();
    }
  });
});
