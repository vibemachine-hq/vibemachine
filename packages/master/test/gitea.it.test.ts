// Integration test of the Gitea git provider (task 14) against a throwaway Gitea container started by
// `scripts/gitea-it.sh` (vibem-test-gitea). Skipped unless VIBEM_IT_GITEA_URL is set — never runs against the
// owner's Gitea (CLAUDE.md rule 6). Every provider here is built the way the master builds them (task VM-828): through
// the `gitea` integration adapter's git facet with a vault-backed config, so the scenarios (runs, merges, pull
// requests, webhooks) run on the migrated adapter.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { loadEnv } from '../src/env.js';
import { ExtensionRegistry, NoGitProvider, type GitProvider } from '@vibem/shared';
import { createProjectRemote } from '../src/git/index.js';
import { GiteaIntegrationAdapter } from '../src/git/gitea-adapter.js';
import { vaultBackedConfig } from '../src/extensions.js';
import { GitProviderService } from '../src/git/providers.js';
import { RepoService } from '../src/projects/repos.js';
import { ProjectService } from '../src/projects/service.js';
import { memoryDb } from './db.js';
import type { Repo, Run } from '@vibem/shared';
import { gitLsRemote, httpReceivePackProbe } from '../src/git/poll.js';
import { testRepoAccess, type RepoAccessDeps } from '../src/git/repo-access.js';
import { NodeRunDispatcher } from '../src/runs/dispatch.js';
import { MergeService } from '../src/runs/merge.js';
import { EventBus } from '../src/events/bus.js';
import { TaskService } from '../src/tasks/service.js';
import { ProviderSync } from '../src/git/provider-sync.js';
import Fastify from 'fastify';
import { GitReadProxy, projectReadProxyUpstream, registerGitReadProxy } from '../src/git/read-proxy.js';
import { freeTestPort } from './ports.js';
import { PROMOTE_YAML, releaseMaster, stepStatus, versionFiles } from './release-pipeline.js';
import { gitCredentials, readProxyUrl, REMOTE_CREDS_ENV, remoteCredentials } from '../../node/src/runs.js';
import {
  credentialHelperScript,
  nodeCredentials,
  readProxyRewrites,
  sessionGitConfig,
} from '../../node/src/workspace.js';

const run = promisify(execFile);
const url = process.env.VIBEM_IT_GITEA_URL;
const token = process.env.VIBEM_IT_GITEA_TOKEN;
const owner = process.env.VIBEM_IT_GITEA_OWNER ?? 'vibem-it';
const userToken = process.env.VIBEM_IT_GITEA_USER_TOKEN;
const baseUrl = url ?? 'http://127.0.0.1:1';

const giteaAdapter = new GiteaIntegrationAdapter();
/** A Gitea provider from the adapter's git facet (Gitea implements every optional method); token read per call. */
function giteaViaAdapter(o: { url: string; owner?: string; token: () => string | undefined }): Required<GitProvider> {
  return giteaAdapter.facets.git(
    vaultBackedConfig({
      name: 'gitea',
      provider: 'gitea',
      kinds: ['git'],
      url: o.url,
      settings: o.owner ? { owner: o.owner } : {},
      secretName: 'GITEA_TOKEN',
      vault: { reveal: () => o.token() ?? '' },
    }),
  ) as Required<GitProvider>;
}

describe.skipIf(!url || !token)('Gitea (adapter git facet, VM-828) against a real Gitea (task 14)', () => {
  const git = giteaViaAdapter({ url: baseUrl, owner, token: () => token });
  const tmp: string[] = [];

  afterAll(async () => {
    for (const d of tmp) await rm(d, { recursive: true, force: true });
  });

  async function api(path: string, auth: string): Promise<number> {
    const res = await fetch(`${url}/api/v1${path}`, { headers: { authorization: auth } });
    return res.status;
  }

  async function push(repo: string, user: string, secret: string, branch = 'main'): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-it-'));
    tmp.push(dir);
    const remote = new URL(`${url}/${owner}/${repo}.git`);
    remote.username = user;
    remote.password = secret;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const g = (...args: string[]) => run('git', args, { cwd: dir, env });
    await g('init', '-q', '-b', 'main');
    await writeFile(join(dir, 'README.md'), '# it\n');
    await g('add', '.');
    await g('-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', 'commit', '-qm', 'init');
    await g('push', '-q', remote.toString(), `main:${branch}`);
  }

  it('reports health', async () => {
    const status = await git.check();
    expect(status).toMatchObject({ kind: 'gitea', ok: true, owner });
    expect(status.version).toMatch(/^\d+\.\d+/);
  });

  it('creates, finds and deletes repos; duplicate names conflict', async () => {
    const repo = await git.createRepo({ name: 'it-proj-workspace', description: 'IT workspace' });
    expect(repo).toMatchObject({ owner, name: 'it-proj-workspace', private: true, empty: true });
    expect(repo.cloneUrl).toContain(`/${owner}/it-proj-workspace.git`);
    await expect(git.createRepo({ name: 'it-proj-workspace' })).rejects.toMatchObject({ code: 'exists' });
    expect((await git.getRepo('it-proj-workspace'))?.fullName).toBe(`${owner}/it-proj-workspace`);
    expect(await git.deleteRepo('it-proj-workspace')).toBe(true);
    expect(await git.getRepo('it-proj-workspace')).toBeNull();
    expect(await git.deleteRepo('it-proj-workspace')).toBe(false);
  });

  it('ambiguous <slug>-<repo> names get a hashed remote; Gitea rejects reserved suffixes (task 191)', async () => {
    const opts = { description: 'IT collision', defaultBranch: 'main' };
    const first = await createProjectRemote(git, 'it-a-b', 'c', opts);
    const second = await createProjectRemote(git, 'it-a', 'b-c', opts);
    expect(first.name).toBe('it-a-b-c');
    expect(second.name).toMatch(/^it-a-b-c-[0-9a-f]{6}$/);
    expect((await git.getRepo(second.name))?.name).toBe(second.name);
    // The repo-name rule rejects these suffixes because Gitea cannot host them.
    await expect(git.createRepo({ name: 'it-reserved.git' })).rejects.toThrow();
    for (const name of [first.name, second.name]) expect(await git.deleteRepo(name)).toBe(true);
  });

  it('commitFiles creates, updates and skips unchanged files (task 192)', async () => {
    await git.createRepo({ name: 'it-commit-workspace' });
    const files = [
      { path: 'docs/vibemachine/state.md', content: '# State\n\nv1 — Стан\n' },
      { path: 'docs/vibemachine/decisions.md', content: '# Decisions\n' },
    ];
    const first = await git.commitFiles({ repo: 'it-commit-workspace', files, message: 'export 1' });
    expect(first.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(first.changed).toHaveLength(2);
    expect(await git.commitFiles({ repo: 'it-commit-workspace', files, message: 'export 2' })).toEqual({
      commit: null,
      changed: [],
    });
    const updated = await git.commitFiles({
      repo: 'it-commit-workspace',
      files: [{ ...files[0]!, content: '# State\n\nv2\n' }, files[1]!],
      message: 'export 3',
    });
    expect(updated.changed).toEqual(['docs/vibemachine/state.md']);
    expect(updated.commit).not.toBe(first.commit);
    // readFile (task VM-24): the content as committed (UTF-8), the blob sha; missing → null.
    const read = await git.readFile!({
      repo: 'it-commit-workspace',
      path: 'docs/vibemachine/state.md',
      branch: 'main',
    });
    expect(read).toMatchObject({ content: '# State\n\nv2\n', sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(await git.readFile!({ repo: 'it-commit-workspace', path: 'docs/vibemachine/none.md' })).toBeNull();
    expect(await git.readFile!({ repo: 'it-commit-workspace', path: 'docs/vibemachine' })).toBeNull();
    expect(await git.deleteRepo('it-commit-workspace')).toBe(true);
  });

  it('seeds files into an empty repo, then adds more to the branch', async () => {
    await git.createRepo({ name: 'it-seed-workspace' });
    await git.seedFiles({
      repo: 'it-seed-workspace',
      message: 'Seed from template',
      files: [
        { path: '.vibemachine/rules.md', content: '# Rules\n\nПравила 😀\n' },
        { path: 'CLAUDE.md', content: '# Generated\n' },
      ],
    });
    const repo = await git.getRepo('it-seed-workspace');
    expect(repo).toMatchObject({ empty: false, defaultBranch: 'main' });
    const read = async (path: string) => {
      const res = await fetch(`${url}/api/v1/repos/${owner}/it-seed-workspace/raw/${path}?ref=main`, {
        headers: { authorization: `token ${token}` },
      });
      return res.ok ? res.text() : `HTTP ${res.status}`;
    };
    expect(await read('.vibemachine/rules.md')).toBe('# Rules\n\nПравила 😀\n');
    await git.seedFiles({ repo: 'it-seed-workspace', message: 'more', files: [{ path: 'b.txt', content: 'b' }] });
    expect(await read('b.txt')).toBe('b');
    expect(await read('CLAUDE.md')).toBe('# Generated\n');
    await expect(
      git.seedFiles({ repo: 'it-seed-workspace', message: 'dup', files: [{ path: 'b.txt', content: 'x' }] }),
    ).rejects.toBeInstanceOf(Error);
    await git.deleteRepo('it-seed-workspace');
  });

  it('issues a token scoped to the project repos only, rotates and revokes it', async () => {
    await git.createRepo({ name: 'it-a-code' });
    await git.createRepo({ name: 'it-a-ref' });
    await git.createRepo({ name: 'it-b-code' });
    const t1 = await git.issueScopedToken({
      principal: 'it-a',
      tokenName: 'runs',
      repos: [
        { name: 'it-a-code', access: 'write' },
        { name: 'it-a-ref', access: 'read' },
      ],
    });
    expect(t1.username).toBe('vibem-it-a');
    const auth = `token ${t1.token}`;
    expect(await api(`/repos/${owner}/it-a-code`, auth)).toBe(200);
    expect(await api(`/repos/${owner}/it-a-ref`, auth)).toBe(200);
    expect(await api(`/repos/${owner}/it-b-code`, auth)).toBe(404);
    // Write access works over git; read-only access cannot push.
    await push('it-a-code', t1.username, t1.token);
    await expect(push('it-a-ref', t1.username, t1.token)).rejects.toThrow();
    await expect(push('it-b-code', t1.username, t1.token)).rejects.toThrow();

    // Re-issuing replaces the token of the same name and drops repos no longer listed.
    const t2 = await git.issueScopedToken({
      principal: 'it-a',
      tokenName: 'runs',
      repos: [{ name: 'it-a-code', access: 'write' }],
    });
    expect(t2.token).not.toBe(t1.token);
    expect(await api(`/repos/${owner}/it-a-code`, auth)).toBe(401);
    expect(await api(`/repos/${owner}/it-a-code`, `token ${t2.token}`)).toBe(200);
    expect(await api(`/repos/${owner}/it-a-ref`, `token ${t2.token}`)).toBe(404);

    // The Repos page's machine account state (task VM-795): read with the admin token, the token keeps working.
    expect(await git.machineAccount('it-a')).toMatchObject({ username: 'vibem-it-a', exists: true, tokens: null });
    expect((await git.machineAccount('it-a'))?.createdAt).toMatch(/^\d{4}-/);
    expect(await api(`/repos/${owner}/it-a-code`, `token ${t2.token}`)).toBe(200);

    expect(await git.revokePrincipal('it-a')).toBe(true);
    expect(await api(`/repos/${owner}/it-a-code`, `token ${t2.token}`)).toBe(401);
    expect(await git.machineAccount('it-a')).toMatchObject({ exists: false });
    expect(await git.revokePrincipal('it-a')).toBe(false);
    for (const r of ['it-a-code', 'it-a-ref', 'it-b-code']) await git.deleteRepo(r);
  });

  it('run tokens (task 238): the read token of a write collaborator cannot push, the push token can; revoked by label', async () => {
    await git.createRepo({ name: 'it-c-code' });
    const repos = [{ name: 'it-c-code', access: 'write' as const }];
    const read = await git.issueScopedToken({ principal: 'it-c', tokenName: 'vibem-runs', scope: 'read', repos });
    const pushTok = await git.issueScopedToken({ principal: 'it-c', tokenName: 'vibem-runs-push', repos });
    // Both coexist; the read token reads but its push is refused by Gitea (SECURITY.md G5).
    expect(await api(`/repos/${owner}/it-c-code`, `token ${read.token}`)).toBe(200);
    await expect(push('it-c-code', read.username, read.token)).rejects.toThrow();
    await push('it-c-code', pushTok.username, pushTok.token);
    await git.revokeScopedTokens('it-c', ['vibem-runs', 'vibem-runs-push']);
    expect(await api(`/repos/${owner}/it-c-code`, `token ${read.token}`)).toBe(401);
    expect(await api(`/repos/${owner}/it-c-code`, `token ${pushTok.token}`)).toBe(401);
    await git.revokeScopedTokens('it-nobody', ['vibem-runs']);
    await git.revokePrincipal('it-c');
    await git.deleteRepo('it-c-code');
  });

  it('protected branches (task 287): the run push token cannot push main or merge_to, only other branches; the admin can', async () => {
    await git.createRepo({ name: 'it-d-code' });
    const repos = [{ name: 'it-d-code', access: 'write' as const }];
    const pushTok = await git.issueScopedToken({ principal: 'it-d', tokenName: 'vibem-runs-push', repos });
    await git.protectBranches!({ repo: 'it-d-code', branches: ['main', 'release'] });
    await git.protectBranches!({ repo: 'it-d-code', branches: ['main', 'release'] }); // idempotent
    await expect(push('it-d-code', pushTok.username, pushTok.token)).rejects.toThrow();
    await expect(push('it-d-code', pushTok.username, pushTok.token, 'release')).rejects.toThrow();
    await push('it-d-code', pushTok.username, pushTok.token, 'vibem/run-01it');
    const me = (await (await fetch(`${url}/api/v1/user`, { headers: { authorization: `token ${token}` } })).json()) as {
      login: string;
    };
    await push('it-d-code', me.login, token!);
    await git.revokePrincipal('it-d');
    await git.deleteRepo('it-d-code');
  });

  it('Test access (VM-2184): a read-only token reads but its push is refused (403); merge_to protection per user; nothing pushed', async () => {
    await git.createRepo({ name: 'it-ta-code' });
    const repos = [{ name: 'it-ta-code', access: 'write' as const }];
    const read = await git.issueScopedToken({ principal: 'it-ta', tokenName: 'vibem-runs', scope: 'read', repos });
    const pushTok = await git.issueScopedToken({ principal: 'it-ta', tokenName: 'vibem-runs-push', repos });
    await push('it-ta-code', pushTok.username, pushTok.token);
    const remote = `${url}/${owner}/it-ta-code.git`;
    // Gitea records pushed branches in its database asynchronously: the branch API knows main a moment later.
    const head = await vi.waitFor(
      async () => {
        const sha = await git.branchHead('it-ta-code', 'main');
        if (!sha) throw new Error('main not listed yet');
        return sha;
      },
      { timeout: 15_000, interval: 250 },
    );
    const repo = {
      id: 'r',
      project_id: 'p',
      name: 'code',
      remote,
      credential: 'TOKEN',
      provider_access: false,
      readonly: false,
      role: 'code',
      merge_to: 'main',
      integration: 'direct',
    } as unknown as Repo;
    const access = (cred: { username: string; password: string }, branchAccess?: RepoAccessDeps['branchAccess']) =>
      testRepoAccess(
        repo,
        {},
        {
          hosts: { get: () => undefined, pin: () => ({}) as never },
          sshKey: () => ({ key: '', secret: null }),
          lsRemoteSsh: () => Promise.reject(new Error('no ssh')),
          lsRemoteHttp: async (r) => ({ heads: await gitLsRemote(r.remote, cred) }),
          pushProbeHttp: (r) => httpReceivePackProbe(r.remote, cred),
          ...(branchAccess ? { branchAccess } : {}),
        },
      );
    expect(await httpReceivePackProbe(remote, { username: read.username, password: read.token })).toEqual({
      status: 403,
      smart: false,
    });
    expect(await access({ username: read.username, password: read.token })).toMatchObject({
      ok: false,
      error: null,
      heads: 1,
      write: { state: 'refused', message: 'push refused (403): the credential cannot write' },
    });
    expect(await access({ username: pushTok.username, password: pushTok.token })).toMatchObject({
      ok: true,
      write: { state: 'ok' },
    });
    // Branch protection: open; VibeMachine's own (task 287) keeps its admin able to push; a rule without push for
    // anyone (research VM-2178 case R3) blocks merges.
    const linked: RepoAccessDeps['branchAccess'] = async (_r, branch) => ({
      provider: 'gitea',
      access: await git.branchPushAccess('it-ta-code', branch),
    });
    const admin = { username: 'x', password: token! };
    expect((await access(admin, linked)).protection).toMatchObject({ state: 'open' });
    await git.protectBranches!({ repo: 'it-ta-code', branches: ['main'] });
    expect(await access(admin, linked)).toMatchObject({ ok: true, protection: { state: 'protected' } });
    const patched = await fetch(`${url}/api/v1/repos/${owner}/it-ta-code/branch_protections/main`, {
      method: 'PATCH',
      headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enable_push: false }),
    });
    expect(patched.status).toBe(200);
    expect(await access(admin, linked)).toMatchObject({
      ok: false,
      error: null,
      write: { state: 'ok' },
      protection: { state: 'blocked', branch: 'main' },
    });
    expect(await git.branchHead('it-ta-code', 'main')).toBe(head);
    await git.revokePrincipal('it-ta');
    await git.deleteRepo('it-ta-code');
  });

  it('the first merge into an empty repo makes the base the default branch and deletes the run branch (VM-3177)', async () => {
    await git.createRepo({ name: 'it-empty-code' });
    const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-empty-'));
    tmp.push(dir);
    const headers = { authorization: `token ${token}` };
    const me = (await (await fetch(`${url}/api/v1/user`, { headers })).json()) as { login: string };
    const remote = new URL(`${url}/${owner}/it-empty-code.git`);
    remote.username = me.login;
    remote.password = token!;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const g = (...args: string[]) =>
      run('git', ['-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', ...args], { cwd: dir, env });
    await g('init', '-q', '-b', 'vibem/run-first');
    await writeFile(join(dir, 'a.txt'), 'a\n');
    await g('add', 'a.txt');
    await g('commit', '-qm', 'first');
    await g('push', '-q', remote.toString(), 'vibem/run-first:vibem/run-first');
    // The server turns the first pushed branch into the default one shortly after the push.
    await expect
      .poll(async () => (await git.getRepo('it-empty-code'))?.defaultBranch, { timeout: 15_000 })
      .toBe('vibem/run-first');
    const input = { repo: 'it-empty-code', head: 'vibem/run-first', base: 'main', title: 'Merge', deleteHead: true };
    expect(await git.mergeBranch!(input)).toEqual({ status: 'fast_forward', sha: expect.any(String) });
    expect((await git.getRepo('it-empty-code'))?.defaultBranch).toBe('main');
    const branches = (await (
      await fetch(`${url}/api/v1/repos/${owner}/it-empty-code/branches`, { headers })
    ).json()) as { name: string }[];
    expect(branches.map((b) => b.name)).toEqual(['main']);
    await git.deleteRepo('it-empty-code');
  });

  it('mergeBranch (task 52): fast-forward, merge commit, up to date, conflict (base untouched), missing branch; deleteMergedBranch (task 300)', async () => {
    await git.createRepo({ name: 'it-m-code' });
    await git.seedFiles({ repo: 'it-m-code', files: [{ path: 'a.txt', content: 'a\n' }], message: 'init' });
    const me = (await (await fetch(`${url}/api/v1/user`, { headers: { authorization: `token ${token}` } })).json()) as {
      login: string;
    };
    const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-merge-'));
    tmp.push(dir);
    const remote = new URL(`${url}/${owner}/it-m-code.git`);
    remote.username = me.login;
    remote.password = token!;
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    const g = (...args: string[]) =>
      run('git', ['-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', ...args], { cwd: dir, env });
    await g('clone', '-q', remote.toString(), '.');
    /** Commits `content` to `file` on a branch from `from` and pushes it. */
    const branch = async (name: string, from: string, file: string, content: string) => {
      await g('fetch', '-q', 'origin');
      await g('checkout', '-q', '-B', name, `origin/${from}`);
      await writeFile(join(dir, file), content);
      await g('add', file);
      await g('commit', '-qm', `${name}: ${file}`);
      await g('push', '-q', 'origin', `${name}:${name}`);
    };
    const mainSha = async () => {
      const r = await fetch(`${url}/api/v1/repos/${owner}/it-m-code/branches/main`, {
        headers: { authorization: `token ${token}` },
      });
      return ((await r.json()) as { commit: { id: string } }).commit.id;
    };
    const title = (h: string) => ({ repo: 'it-m-code', head: h, base: 'main', title: `Merge ${h}`, deleteHead: true });

    await branch('vibem/run-ff', 'main', 'a.txt', 'a ff\n');
    const ff = await git.mergeBranch!(title('vibem/run-ff'));
    expect(ff).toEqual({ status: 'fast_forward', sha: await mainSha() });

    // Diverged without overlap: a merge commit.
    await branch('vibem/run-side', 'main', 'side.txt', 'side\n');
    await branch('vibem/run-other', 'main', 'other.txt', 'other\n');
    expect(await git.mergeBranch!(title('vibem/run-side'))).toMatchObject({ status: 'fast_forward' });
    const merged = await git.mergeBranch!(title('vibem/run-other'));
    expect(merged).toEqual({ status: 'merged', sha: await mainSha() });

    // The same line changed on both sides: a conflict; main stays where it was.
    await branch('vibem/run-c1', 'main', 'a.txt', 'one\n');
    await branch('vibem/run-c2', 'main', 'a.txt', 'two\n');
    expect((await git.mergeBranch!(title('vibem/run-c1'))).status).toBe('fast_forward');
    const before = await mainSha();
    expect(await git.mergeBranch!(title('vibem/run-c2'))).toEqual({ status: 'conflict', files: ['a.txt'] });
    expect(await mainSha()).toBe(before);
    // What a merge run does: a branch from main merges the conflicting branch, resolves and commits; it then merges.
    await g('fetch', '-q', 'origin');
    await g('checkout', '-q', '-B', 'vibem/run-fix', 'origin/main');
    await g('merge', '-q', 'origin/vibem/run-c2').catch(() => undefined);
    await writeFile(join(dir, 'a.txt'), 'one and two\n');
    await g('add', 'a.txt');
    await g('commit', '-qm', 'merge: vibem/run-c2 (P-9)');
    await g('push', '-q', 'origin', 'vibem/run-fix:vibem/run-fix');
    const cleanup = { repo: 'it-m-code', branch: 'vibem/run-c2', base: 'main' };
    expect(await git.deleteMergedBranch!(cleanup)).toBe('not_merged'); // task 300: main lacks c2 yet
    expect((await git.mergeBranch!(title('vibem/run-fix'))).status).toBe('fast_forward');
    expect(await git.deleteMergedBranch!(cleanup)).toBe('deleted');
    expect(await git.deleteMergedBranch!(cleanup)).toBe('missing');
    const raw = await fetch(`${url}/api/v1/repos/${owner}/it-m-code/raw/a.txt?ref=main`, {
      headers: { authorization: `token ${token}` },
    });
    expect(await raw.text()).toBe('one and two\n');

    // Nothing new: a branch at main.
    await g('fetch', '-q', 'origin');
    await g('push', '-q', 'origin', 'origin/main:refs/heads/vibem/run-same');
    expect(await git.mergeBranch!(title('vibem/run-same'))).toEqual({ status: 'up_to_date' });
    // Already merged: an older commit of main.
    await g('push', '-q', 'origin', 'origin/main~1:refs/heads/vibem/run-old');
    expect(await git.mergeBranch!(title('vibem/run-old'))).toEqual({ status: 'up_to_date' });
    expect((await git.mergeBranch!(title('vibem/run-nope'))).status).toBe('missing');

    // Branch protection (VM-2250): refused with Gitea's text, at once; main and the run branch stay.
    const protect = async (rule: Record<string, unknown>) => {
      const res = await fetch(`${url}/api/v1/repos/${owner}/it-m-code/branch_protections`, {
        method: 'POST',
        headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ rule_name: 'main', ...rule }),
      });
      expect(res.status, await res.text()).toBe(201);
    };
    const unprotect = () =>
      fetch(`${url}/api/v1/repos/${owner}/it-m-code/branch_protections/main`, {
        method: 'DELETE',
        headers: { authorization: `token ${token}` },
      });
    const rules: [string, Record<string, unknown>][] = [
      ['approvals', { required_approvals: 1 }],
      ['checks', { enable_status_check: true, status_check_contexts: ['ci/test'] }],
      ['whitelist', { enable_merge_whitelist: true, merge_whitelist_usernames: [] }],
    ];
    for (const [name, rule] of rules) {
      await branch(`vibem/run-${name}`, 'main', `${name}.txt`, name);
      await protect(rule);
      const tip = await mainSha();
      const refused = await git.mergeBranch!(title(`vibem/run-${name}`));
      expect(refused, name).toMatchObject({ status: 'refused', message: expect.stringContaining('(405): ') });
      expect(await mainSha()).toBe(tip);
      expect(await git.branchHead('it-m-code', `vibem/run-${name}`)).not.toBeNull();
      await unprotect();
    }
    await git.deleteRepo('it-m-code');
  }, 120_000);

  it.skipIf(!userToken)(
    'a pull request of another repo with the same branch names is never reused (VM-2413)',
    async () => {
      const call = async (auth: string, method: string, path: string, body?: unknown) => {
        const r = await fetch(`${url}/api/v1${path}`, {
          method,
          headers: { authorization: `token ${auth}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
        return (r.status === 204 ? {} : await r.json().catch(() => ({}))) as { login: string; number: number };
      };
      const user = giteaViaAdapter({ url: baseUrl, token: () => userToken });
      const me = (await call(userToken!, 'GET', '/user')).login;
      const other = (await call(token!, 'GET', '/user')).login;
      const repo = 'it-fork-code';
      const commit = (p: typeof user, branch: string, path: string) =>
        p.commitFiles({ repo, branch, files: [{ path, content: `${path}\n` }], message: path });
      await user.createRepo({ name: repo });
      await user.seedFiles({ repo, files: [{ path: 'a.txt', content: 'a\n' }], message: 'init' });
      await call(userToken!, 'PATCH', `/repos/${me}/${repo}`, { private: false });
      await call(userToken!, 'POST', `/repos/${me}/${repo}/branches`, { new_branch_name: 'develop' });
      await commit(user, 'develop', 'ours.txt');
      await call(token!, 'POST', `/repos/${me}/${repo}/forks`, {});
      const fork = giteaViaAdapter({ url: baseUrl, owner: other, token: () => token });
      await commit(fork, 'develop', 'theirs.txt');
      const input = { repo, head: 'develop', base: 'main', title: 'Release', body: 'b' };
      const own = await user.openPullRequest(input);
      // Opened last, so it leads the list.
      const foreign = await call(token!, 'POST', `/repos/${me}/${repo}/pulls`, {
        head: `${other}:develop`,
        base: 'main',
        title: 'theirs',
      });
      expect(foreign.number).not.toBe(own.number);
      expect((await user.openPullRequest({ ...input, title: 'Release 2' })).number).toBe(own.number);
      expect((await user.mergeBranch(input)).status).toMatch(/fast_forward|merged/);
      expect(await user.readFile({ repo, path: 'ours.txt', branch: 'main' })).not.toBeNull();
      expect(await user.readFile({ repo, path: 'theirs.txt', branch: 'main' })).toBeNull();
      expect(await user.getPullRequest(repo, foreign.number)).toMatchObject({ state: 'open', title: 'theirs' });
      await fork.deleteRepo(repo);
      await user.deleteRepo(repo);
    },
    60_000,
  );

  it('pipeline git steps (VM-1359): a merge commit where a fast-forward would do, tags never moved, commit statuses', async () => {
    await git.createRepo({ name: 'it-rel' });
    await git.seedFiles({ repo: 'it-rel', files: [{ path: 'a.txt', content: 'a\n' }], message: 'init' });
    await git.commitFiles({ repo: 'it-rel', files: [{ path: 'a.txt', content: 'a\n' }], message: 'noop' });
    const api = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${url}/api/v1/repos/${owner}/it-rel${path}`, {
        method,
        headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return (r.status === 204 ? {} : await r.json()) as Record<string, unknown>;
    };
    const head = async (b: string) => ((await api('GET', `/branches/${b}`)).commit as { id: string }).id;
    // develop = main + one commit: fast-forwardable, yet merged with a merge commit.
    await api('POST', '/branches', { new_branch_name: 'develop', old_branch_name: 'main' });
    await git.commitFiles({
      repo: 'it-rel',
      files: [{ path: 'b.txt', content: 'b\n' }],
      message: 'b',
      branch: 'develop',
    });
    const base = await head('main');
    const dev = await head('develop');
    const merged = await git.mergeBranch!({
      repo: 'it-rel',
      head: 'develop',
      base: 'main',
      title: 'Release 1',
      noFastForward: true,
    });
    expect(merged).toMatchObject({ status: 'merged' });
    const main = await head('main');
    expect(main).not.toBe(dev);
    const commit = (await api('GET', `/git/commits/${main}`)) as { parents: { sha: string }[] };
    expect(commit.parents.map((x) => x.sha).sort()).toEqual([base, dev].sort());

    // Tags: annotated at main, an existing one is not moved, a missing ref is `missing`.
    expect(await git.createTag!({ repo: 'it-rel', name: 'v1.0.0', ref: 'main', message: 'Release 1.0.0' })).toEqual({
      status: 'created',
      sha: main,
    });
    expect(await git.tagSha!('it-rel', 'v1.0.0')).toBe(main);
    expect(await git.createTag!({ repo: 'it-rel', name: 'v1.0.0', ref: 'develop' })).toEqual({
      status: 'exists',
      sha: main,
    });
    expect(await git.createTag!({ repo: 'it-rel', name: 'light', ref: dev })).toEqual({ status: 'created', sha: dev });
    expect((await git.createTag!({ repo: 'it-rel', name: 'v2', ref: 'nope' })).status).toBe('missing');
    expect(await git.tagSha!('it-rel', 'nope')).toBeNull();

    // Commit statuses of the commit a tag names: none, then a failure and a success (newest per context).
    expect(await git.commitChecks!('it-rel', 'v1.0.0')).toEqual({ sha: main, checks: [] });
    await api('POST', `/statuses/${main}`, { state: 'pending', context: 'ci/gate', description: 'running' });
    await api('POST', `/statuses/${main}`, { state: 'failure', context: 'ci/gate', description: 'tests failed' });
    await api('POST', `/statuses/${main}`, {
      state: 'success',
      context: 'ci/images',
      target_url: 'https://ci.example.com/2',
    });
    const checks = await git.commitChecks!('it-rel', 'v1.0.0');
    expect(checks?.sha).toBe(main);
    expect(checks?.checks.map((c) => [c.name, c.state]).sort()).toEqual([
      ['ci/gate', 'failure'],
      ['ci/images', 'success'],
    ]);
    expect(await git.commitChecks!('it-rel', 'nope')).toBeNull();
    // 60 contexts, the failed one reported first (= on the last page) and, on another commit, last (VM-2892).
    for (const [ref, bad] of [
      ['main', 0],
      ['develop', 59],
    ] as const) {
      const sha = ref === 'main' ? main : dev;
      const before = (await git.commitChecks!('it-rel', ref))!.checks.length;
      for (let i = 0; i < 60; i++) {
        await api('POST', `/statuses/${sha}`, { state: i === bad ? 'failure' : 'success', context: `many/${i}` });
      }
      const all = (await git.commitChecks!('it-rel', ref))!.checks;
      expect(all).toHaveLength(before + 60);
      expect(all.filter((c) => c.name.startsWith('many/') && c.state === 'failure').map((c) => c.name)).toEqual([
        `many/${bad}`,
      ]);
    }
    await git.deleteRepo('it-rel');
  }, 120_000);

  it('release pipelines (VM-1361, VM-1388, VM-1479): nightly-promote fast-forwards the tested develop; release tags main and bumps develop', async () => {
    await git.createRepo({ name: 'it-release' });
    await git.seedFiles({ repo: 'it-release', files: versionFiles('0.4.0', 'it-release'), message: 'init' });
    await git.commitFiles({ repo: 'it-release', files: [{ path: 'a.txt', content: 'a\n' }], message: 'a' });
    const api = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`${url}/api/v1/repos/${owner}/it-release${path}`, {
        method,
        headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return (r.status === 204 ? {} : await r.json()) as Record<string, unknown>;
    };
    const head = async (b: string) => ((await api('GET', `/branches/${b}`)).commit as { id: string }).id;
    const status = async (ref: string, context: string, state: string) =>
      api('POST', `/statuses/${await head(ref)}`, { state, context });
    await api('POST', '/branches', { new_branch_name: 'develop', old_branch_name: 'main' });
    const develop = (files: { path: string; content: string }[], message: string) =>
      git.commitFiles({ repo: 'it-release', files, message, branch: 'develop' });
    await develop(versionFiles('0.5.0', 'it-release'), 'chore(release): v0.5.0');

    const m = await releaseMaster({ git, repo: 'it-release' });
    try {
      const promote = await m.addRelease(PROMOTE_YAML);
      const release = await m.addRelease();

      // No Nightly gate on develop yet: nothing promoted (no failure, VM-1563); another green check does not count.
      await status('develop', 'ci/other', 'success');
      const before = await head('main');
      const none = await m.promote(promote);
      expect(none.status).toBe('succeeded');
      expect(stepStatus(none)).toMatchObject({ gate: 'succeeded', promote: 'skipped' });
      expect(none.steps.find((s) => s.name === 'promote')!.error).toContain(
        'no green Nightly gate on the last 3 commits',
      );
      expect(await head('main')).toBe(before);

      // A green gate: main fast-forwards to the tested develop head (no merge commit).
      await status('develop', 'Nightly gate', 'success');
      const dev = await head('develop');
      const promoted = await m.promote(promote);
      expect(promoted.status, JSON.stringify(promoted.steps)).toBe('succeeded');
      expect(await head('main')).toBe(dev);
      expect(await m.promote(promote)).toMatchObject({ status: 'succeeded' }); // contained already: nothing to do

      // The release tags that main commit once CI of main is green; nothing is merged.
      await status('main', 'ci/gate', 'success');
      const plan = await m.call('POST', `/pipelines/${release}/test`, m.owner, {});
      expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
      const first = await m.release(release);
      expect(first.status, JSON.stringify(first.steps)).toBe('succeeded');
      expect(await head('main')).toBe(dev);
      expect(await git.tagSha!('it-release', 'v0.5.0')).toBe(dev);
      expect(((await api('GET', '/tags/v0.5.0')) as { message?: string }).message?.trim()).toBe('VibeMachine v0.5.0');
      // VM-1479: then develop moves to 0.5.1 in every file in one commit; main keeps 0.5.0.
      expect(first.steps.find((s) => s.name === 'next-version')!.outputs).toMatchObject({
        version: '0.5.1',
        changed: 'true',
      });
      for (const f of versionFiles('0.5.1', 'it-release')) {
        expect((await git.readFile!({ repo: 'it-release', path: f.path, branch: 'develop' }))?.content).toBe(f.content);
      }
      expect((await git.readFile!({ repo: 'it-release', path: 'package.json', branch: 'main' }))?.content).toContain(
        '0.5.0',
      );
      expect(((await api('GET', '/branches/develop')).commit as { message?: string }).message?.trim()).toBe(
        'chore(release): develop moves to the version after v0.5.0',
      );

      // The same version again: refused before the tag.
      const second = await m.release(release);
      expect(second.status).toBe('failed');
      expect(stepStatus(second)).toMatchObject({ version: 'succeeded', 'new-version': 'failed' });
      expect(second.steps.find((s) => s.name === 'new-version')!.error).toContain('tag v0.5.0 exists already');

      // A red gate on the next develop head (the bump) leaves main alone: the newest green one is main's commit.
      await status('develop', 'Nightly gate', 'failure');
      const red = await m.promote(promote);
      expect(stepStatus(red)).toMatchObject({ gate: 'succeeded', promote: 'succeeded' });
      expect(red.steps.find((s) => s.name === 'gate')!.outputs.sha).toBe(dev);
      expect(await head('main')).toBe(dev);
      // So the release still reads 0.5.0 from main (develop's 0.5.1 is untested) and refuses it.
      const early = await m.release(release);
      expect(stepStatus(early)).toMatchObject({ version: 'succeeded', 'new-version': 'failed' });
      expect(await git.tagSha!('it-release', 'v0.5.1')).toBeNull();

      // VM-1405: green gate on a commit, then develop moves on. Gitea merges only branch heads, so the promotion
      // refuses instead of merging the untested head.
      await status('develop', 'Nightly gate', 'success');
      const tested = await head('develop');
      await develop([{ path: 'b.txt', content: 'b\n' }], 'feat: untested');
      const moved = await m.promote(promote);
      expect(stepStatus(moved)).toMatchObject({ gate: 'succeeded', promote: 'failed' });
      expect(moved.steps.find((s) => s.name === 'gate')!.outputs.sha).toBe(tested);
      expect(moved.steps.find((s) => s.name === 'promote')!.error).toContain('merges only branch heads');
      expect(await head('main')).toBe(dev);
    } finally {
      await m.close();
      await git.deleteRepo('it-release');
    }
  }, 180_000);

  it('POST /projects creates the repos in Gitea with the workspace template (task 15)', async () => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const ownerToken = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { authorization: `Bearer ${ownerToken}` },
        payload: { name: 'IT Test Proj', repos: [{ name: 'code' }] },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ slug: 'it-test-proj', key_prefix: 'ITP' });
      const ws = await git.getRepo('it-test-proj-workspace');
      expect(ws).toMatchObject({ empty: false, defaultBranch: 'main', private: true });
      expect(await git.getRepo('it-test-proj-code')).toMatchObject({ empty: true });
      const raw = await fetch(`${url}/api/v1/repos/${owner}/it-test-proj-workspace/raw/.vibemachine/rules.md`, {
        headers: { authorization: `token ${token}` },
      });
      expect(await raw.text()).toContain('# IT Test Proj — agent rules');
      const rows = mdb.repos.repos.list((res.json() as { id: string }).id);
      expect(rows.find((r) => r.name === 'code')?.remote).toBe(`${url}/${owner}/it-test-proj-code.git`);
    } finally {
      await app.close();
      mdb.close();
      await git.deleteRepo('it-test-proj-workspace');
      await git.deleteRepo('it-test-proj-code');
    }
  });

  it("a project controller cannot add another project's Gitea repo; its own remotes carry no provider access (task 414)", async () => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const ownerToken = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
    });
    const call = (url: string, payload: Record<string, unknown>, bearer: string) =>
      app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${bearer}` }, payload });
    try {
      const a = (await call('/projects', { name: 'G Victim' }, ownerToken)).json() as { id: string };
      const b = (await call('/projects', { name: 'G Thief' }, ownerToken)).json() as { id: string };
      const victim = mdb.repos.repos.list(a.id).find((r) => r.role === 'workspace')!;
      expect(victim.provider_access).toBe(true);
      const ctlB = tokens.create({ scope: `controller:${b.id}` }).secret;
      const res = await call(`/projects/${b.id}/repos`, { name: 'loot', remote: victim.remote }, ctlB);
      expect(res.statusCode).toBe(403);
      // A remote Gitea does not host: allowed, without provider access.
      const other = await call(`/projects/${b.id}/repos`, { name: 'lib', remote: `${url}/${owner}/nope.git` }, ctlB);
      expect(other.statusCode).toBe(201);
      expect(other.json()).toMatchObject({ provider_access: false });
    } finally {
      await app.close();
      mdb.close();
      for (const name of ['g-victim-workspace', 'g-thief-workspace']) await git.deleteRepo(name).catch(() => false);
    }
  });

  it("the owner push token keeps a running run's access to the project's other repos (task 508)", async () => {
    const mdb = memoryDb();
    const tokens = new TokenService({ repos: mdb.repos });
    const ownerToken = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      git,
    });
    const call = (method: 'POST' | 'DELETE', path: string, payload?: Record<string, unknown>) =>
      app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${ownerToken}` }, payload });
    try {
      const created = await call('POST', '/projects', { name: 'G Push', repos: [{ name: 'lib' }] });
      expect(created.statusCode).toBe(201);
      const id = (created.json() as { id: string }).id;
      // A run of the project holds a token of the machine account (principal = slug) on both repos, like dispatch.
      const runTok = await git.issueScopedToken({
        principal: 'g-push',
        tokenName: 'vibem-run-it508-push',
        repos: [
          { name: 'g-push-workspace', access: 'write' },
          { name: 'g-push-lib', access: 'write' },
        ],
      });
      const auth = `token ${runTok.token}`;
      expect(await api(`/repos/${owner}/g-push-lib`, auth)).toBe(200);
      // The owner's own push token for the workspace repo (folder import) must not drop the run's lib access.
      const pt = await call('POST', `/projects/${id}/repos/workspace/push-token`);
      expect(pt.statusCode, pt.body).toBeLessThan(300);
      expect(await api(`/repos/${owner}/g-push-lib`, auth)).toBe(200);
      expect(await api(`/repos/${owner}/g-push-workspace`, auth)).toBe(200);
      await push('g-push-lib', runTok.username, runTok.token, 'vibem/run-it508');
      const del = await call('DELETE', `/projects/${id}/repos/workspace/push-token`);
      expect(del.statusCode, del.body).toBeLessThan(300);
      expect(await api(`/repos/${owner}/g-push-lib`, auth)).toBe(200);
    } finally {
      await app.close();
      mdb.close();
      await git.revokePrincipal('g-push').catch(() => false);
      for (const name of ['g-push-workspace', 'g-push-lib']) await git.deleteRepo(name).catch(() => false);
    }
  });

  it('provider refs on an added (non-env) Gitea resolve to its clone URL, which a run token clones (task VM-48)', async () => {
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    const db = memoryDb();
    const providers = new GitProviderService({
      repos: db.repos,
      registry,
      env: { gitProvider: 'none', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'GITEA_ADMIN_TOKEN' },
      createGitea: (cfg) => giteaViaAdapter({ url: cfg.url, owner: cfg.owner ?? undefined, token: () => token }),
    });
    providers.seed();
    providers.create({ name: 'home-gitea', kind: 'gitea', url: baseUrl, owner, token_secret: 'HOME_GITEA' }, 'owner');
    try {
      await git.createRepo({ name: 'it-ref-ws' });
      await git.createRepo({ name: 'it-ref-lib' });
      const admin = (await git.gitCredential())!;
      await push('it-ref-ws', admin.username, admin.password);
      const projects = new ProjectService({ db, git: new NoGitProvider(), gitFor: providers });
      const p = await projects.create(
        {
          name: 'It Ref',
          git_provider: 'home-gitea',
          repos: [
            { name: 'workspace', role: 'workspace', remote: `gitea:${owner}/it-ref-ws` },
            { name: 'lib', role: 'code', remote: `home-gitea:${owner}/it-ref-lib` },
          ],
        },
        'owner',
      );
      const stored = new Map(db.repos.repos.list(p.id).map((r) => [r.name, r]));
      expect(stored.get('workspace')).toMatchObject({ remote: `${url}/${owner}/it-ref-ws.git`, provider_access: true });
      expect(stored.get('lib')?.remote).toBe(`${url}/${owner}/it-ref-lib.git`);
      // What a run gets: a scoped read token for the resolved repos; git clones the stored remote with it.
      const t = await providers.forProject(p.id).issueScopedToken({
        principal: 'it-ref',
        tokenName: 'run',
        repos: [{ name: 'it-ref-ws', access: 'read' }],
      });
      const remote = new URL(stored.get('workspace')!.remote);
      remote.username = t.username;
      remote.password = t.token;
      const out = await run('git', ['ls-remote', remote.toString(), 'main'], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      expect(out.stdout).toMatch(/refs\/heads\/main/);
      // A repo the provider does not have: refused at save time.
      const repos = new RepoService({ db, git: new NoGitProvider(), gitFor: providers });
      await expect(
        repos.create(p, { name: 'gone', role: 'code', remote: `gitea:${owner}/it-ref-missing` }, 'owner'),
      ).rejects.toMatchObject({ statusCode: 400 });
    } finally {
      await git.revokePrincipal('it-ref').catch(() => false);
      for (const r of ['it-ref-ws', 'it-ref-lib']) await git.deleteRepo(r).catch(() => false);
      db.close();
    }
  });

  /**
   * Task VM-178: a project created on an added (non-env) Gitea provider, run through the real dispatcher: the session
   * env must let the node clone and push the provisioned repos with provider tokens, no repo credential.
   */
  async function addedProviderRun(
    providerToken: string,
    providerOwner: string | undefined,
    slugName: string,
    readProxy?: GitReadProxy,
  ) {
    const registry = new ExtensionRegistry();
    registry.registerBuiltin('git', new NoGitProvider());
    const db = memoryDb();
    const providers = new GitProviderService({
      repos: db.repos,
      registry,
      env: { gitProvider: 'none', giteaUrl: undefined, giteaOwner: undefined, giteaTokenSecret: 'GITEA_ADMIN_TOKEN' },
      createGitea: (cfg) =>
        giteaViaAdapter({ url: cfg.url, owner: cfg.owner ?? undefined, token: () => providerToken }),
    });
    providers.seed();
    providers.create(
      {
        name: 'home-gitea',
        kind: 'gitea',
        url: baseUrl,
        token_secret: 'HOME_GITEA',
        ...(providerOwner ? { owner: providerOwner } : {}),
      },
      'owner',
    );
    providers.setDefault('home-gitea', 'owner');
    const projects = new ProjectService({ db, git: new NoGitProvider(), gitFor: providers });
    const p = await projects.create({ name: slugName }, 'system');
    const ws = db.repos.repos.list(p.id).find((r) => r.role === 'workspace')!;
    expect(ws).toMatchObject({ provider_access: true, credential: null });
    const tokens = new TokenService({ repos: db.repos });
    const logged: string[] = [];
    const dispatcher = new NodeRunDispatcher({
      repos: db.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs: { end: () => undefined } as never,
      tokens,
      git: new NoGitProvider(),
      gitFor: providers,
      log: (msg, data) => logged.push(`${msg} ${JSON.stringify(data ?? {})}`),
      ...(readProxy ? { readProxy } : {}),
    });
    const nodeId = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never).id;
    const r = db.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: nodeId,
    } as never) as Run;
    await dispatcher.start(r);
    const env = dispatcher.sessionEnv({ id: r.id, project_id: p.id, node_id: nodeId });
    return { db, p, ws, env, logged, dispatcher, providers, runId: r.id };
  }

  /** Clones and pushes `remote` like the node does: its credential helper answers from the session env. */
  async function nodeCloneAndPush(remote: string, env: Record<string, string>, branch: string) {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-it-node-'));
    tmp.push(dir);
    const creds = gitCredentials(env);
    const remoteCreds = remoteCredentials(env);
    const c =
      creds ?? (remoteCreds.workspace ? { ...remoteCreds.workspace, origin: new URL(remote).origin } : undefined);
    const { args, env: credEnv } = c ? nodeCredentials(c) : { args: [], env: {} };
    const genv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...credEnv };
    const g = (...a: string[]) => run('git', [...args, ...a], { cwd: dir, env: genv });
    await g('clone', '-q', remote, 'w');
    await writeFile(join(dir, 'w', 'NOTE.md'), 'run\n');
    const gw = (...a: string[]) => run('git', [...args, '-C', join(dir, 'w'), ...a], { env: genv });
    await gw('add', '.');
    await gw('-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', 'commit', '-qm', 'run');
    await gw('push', '-q', 'origin', `HEAD:${branch}`);
  }

  it('a project on an added Gitea (admin token): the run session env clones and pushes, no credential (task VM-178)', async () => {
    const t = await addedProviderRun(token!, owner, 'It Added Admin');
    try {
      expect(t.logged).toEqual([]);
      expect(t.env).toMatchObject({ VIBEM_GIT_TOKEN: expect.any(String), VIBEM_GIT_PUSH_TOKEN: expect.any(String) });
      await nodeCloneAndPush(t.ws.remote, t.env, `vibem/run-${t.runId}`);
    } finally {
      await t.providers
        .forProject(t.p.id)
        .revokePrincipal?.(t.p.slug)
        .catch(() => false);
      await git.deleteRepo(`${t.p.slug}-workspace`).catch(() => false);
      t.db.close();
    }
  }, 120_000);

  it.skipIf(!userToken)(
    'a project on an added Gitea with a regular token: the node clones and pushes (task VM-178)',
    async () => {
      const t = await addedProviderRun(userToken!, undefined, 'It Added Regular');
      try {
        await nodeCloneAndPush(t.ws.remote, t.env, `vibem/run-${t.runId}`);
      } finally {
        const user = giteaViaAdapter({ url: baseUrl, token: () => userToken });
        await user.deleteRepo(`${t.p.slug}-workspace`).catch(() => false);
        t.db.close();
      }
    },
    120_000,
  );

  it.skipIf(!userToken)(
    "one project on two hosts (VM-3117): each repo is created, cloned, pushed and merged with its own host's account",
    async () => {
      const t = await addedProviderRun(token!, owner, 'It Two Hosts');
      const user = giteaViaAdapter({ url: baseUrl, token: () => userToken });
      const gitFor = {
        forProject: (id: string) => t.providers.forProject(id),
        forRepo: (r: { project_id: string; host?: string | null }) =>
          r.host === 'personal' ? user : t.providers.forProject(r.project_id),
        nameFor: (id: string) => t.providers.nameFor(id),
      };
      const repos = new RepoService({
        db: t.db,
        git: new NoGitProvider(),
        gitFor: gitFor as never,
        host: (name) => Promise.resolve({ name, git: user }),
      });
      const remoteName = `it-two-hosts-${Date.now()}`;
      try {
        const add = (name: string) =>
          repos.create(t.p, { name, host: 'personal', remote_name: remoteName, default_branch: 'main' }, 'owner');
        const port = await add('port');
        expect(port).toMatchObject({ host: 'personal', provider_access: true });
        expect(port.remote).toContain(`/vibem-user/${remoteName}.git`);
        expect(await user.getRepo(remoteName)).toMatchObject({ name: remoteName });
        expect(await api(`/repos/vibem-user/${remoteName}`, '')).toBe(404); // private
        await expect(add('again')).rejects.toMatchObject({ statusCode: 409 });
        expect(
          t.db.repos.repos
            .list(t.p.id)
            .map((r) => r.name)
            .sort(),
        ).toEqual(['port', 'workspace']);
        await user.seedFiles({ repo: remoteName, message: 'seed', files: [{ path: 'README.md', content: 'x\n' }] });

        const dispatcher = new NodeRunDispatcher({
          repos: t.db.repos,
          nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
          runs: { end: () => undefined } as never,
          tokens: new TokenService({ repos: t.db.repos }),
          git: new NoGitProvider(),
          gitFor: gitFor as never,
        });
        const first = t.db.repos.runs.get(t.runId)!;
        const r = t.db.repos.runs.create({
          project_id: t.p.id,
          mode: 'dev',
          provider: 'claude',
          model: 'm',
          effort: 'low',
          node_id: first.node_id,
        } as never) as Run;
        await dispatcher.start(r);
        const env = dispatcher.sessionEnv({ id: r.id, project_id: t.p.id, node_id: first.node_id! });
        const branch = `vibem/run-${r.id}`;
        await nodeCloneAndPush(t.ws.remote, env, branch);
        const cred = remoteCredentials(env).port!;
        expect(cred.username).toBe('vibem-user');
        // The node picks the credential by repo; its own path for `port`.
        const portEnv = {
          [REMOTE_CREDS_ENV]: JSON.stringify([
            { repo: 'workspace', remote: port.remote, username: cred.username, password: cred.token },
          ]),
        };
        await nodeCloneAndPush(port.remote, portEnv, branch);
        for (const row of t.db.repos.repos.list(t.p.id)) {
          const host = gitFor.forRepo(row);
          const name = row.host ? remoteName : `${t.p.slug}-workspace`;
          const merged = await host.mergeBranch!({ repo: name, base: 'main', head: branch, title: 'merge' });
          expect(merged.status).toBe('fast_forward');
        }
      } finally {
        await user.deleteRepo(remoteName).catch(() => false);
        await git.deleteRepo(`${t.p.slug}-workspace`).catch(() => false);
        t.db.close();
      }
    },
    120_000,
  );

  it.skipIf(!userToken)(
    'a non-admin user end to end (VM-238): the run clones its repo through the read proxy, cannot push or reach other repos, loses access at run end',
    async () => {
      const readProxy = new GitReadProxy();
      const t = await addedProviderRun(userToken!, undefined, 'It Proxy Regular', readProxy);
      const user = giteaViaAdapter({ url: baseUrl, token: () => userToken });
      const app = Fastify({ logger: false });
      try {
        // The master's proxy, wired like buildApp does (the grant's run → its project → provider repo + credential).
        registerGitReadProxy(
          app,
          readProxy,
          projectReadProxyUpstream(t.db.repos, (repo) => t.providers.forRepo(repo)),
        );
        const port = await freeTestPort();
        await app.listen({ host: '127.0.0.1', port });
        const master = `http://127.0.0.1:${port}`;
        // What reaches the container: a proxy read token, never the Gitea token (the node strips the provider creds).
        const container = Object.fromEntries(Object.entries(t.env).filter(([k]) => k !== REMOTE_CREDS_ENV));
        expect(container).toMatchObject({ VIBEM_GIT_USER: 'vibem-run', VIBEM_GIT_PROXY: '/git-proxy' });
        expect(JSON.stringify(container)).not.toContain(userToken!);
        expect(container.VIBEM_GITEA_URL).toBeUndefined(); // no Gitea MCP server in regular mode
        // The node clones and pushes the run branch with the provider credential (VM-178), so the repo has content.
        const branch = `vibem/run-${t.runId}`;
        await nodeCloneAndPush(t.ws.remote, t.env, branch);

        // The run side, with the node's own session git config: provider remote → <master>/git-proxy/<name>.git.
        const proxy = readProxyUrl(master, t.env);
        expect(proxy).toBe(`${master}/git-proxy`);
        const repos = [{ name: t.ws.name, remote: t.ws.remote }];
        const proxied = readProxyRewrites(proxy, repos, remoteCredentials(t.env));
        expect(proxied).toHaveLength(1);
        const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-it-run-'));
        tmp.push(dir);
        const helper = join(dir, 'git-credential-vibem');
        await writeFile(
          helper,
          credentialHelperScript(
            proxied.map((p) => p.proxy),
            proxy,
          ),
          { mode: 0o755 },
        );
        const gitconfig = join(dir, 'gitconfig');
        await writeFile(gitconfig, sessionGitConfig(helper, [], [], proxied));
        const runEnv = {
          PATH: process.env.PATH ?? '',
          HOME: dir,
          GIT_CONFIG_GLOBAL: gitconfig,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          VIBEM_GIT_USER: container.VIBEM_GIT_USER!,
          VIBEM_GIT_TOKEN: container.VIBEM_GIT_TOKEN!,
        };
        const g = (...a: string[]) => run('git', a, { cwd: dir, env: runEnv });
        // Clone by the provider URL the repo has in the workspace; the rewrite sends it through the proxy.
        await g('clone', '-q', '-b', branch, t.ws.remote, 'w');
        expect((await g('-C', 'w', 'log', '-1', '--format=%s')).stdout.trim()).toBe('run');
        expect((await g('-C', 'w', 'ls-remote', '--heads', 'origin')).stdout).toContain(`refs/heads/${branch}`);
        expect((await g('-C', 'w', 'fetch', '-q', 'origin')).stderr).toBe('');
        // Pushes through the proxy are refused (the session config has no dead push URL here, so this is the proxy).
        await writeFile(join(dir, 'w', 'PUSH.md'), 'x\n');
        await g('-C', 'w', 'add', '.');
        await g('-C', 'w', 'commit', '-qm', 'push attempt');
        await expect(g('-C', 'w', 'push', '-q', proxied[0]!.proxy, 'HEAD:refs/heads/from-run')).rejects.toThrow();
        expect(await user.getRepo(`${t.p.slug}-workspace`)).toBeTruthy();
        const nodeGit = nodeCredentials({
          ...remoteCredentials(t.env)[t.ws.name]!,
          origin: new URL(t.ws.remote).origin,
        });
        const heads = await run('git', [...nodeGit.args, 'ls-remote', '--heads', t.ws.remote], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...nodeGit.env },
        });
        expect(heads.stdout).not.toContain('from-run');
        // Another repo of the same Gitea user is not reachable with the run's token (404 like an unknown name).
        await user.createRepo({ name: 'it-proxy-other' });
        // The session helper gives no credentials for it; even with the run's token in the URL the proxy says 404.
        await expect(g('ls-remote', `${proxy}/it-proxy-other.git`)).rejects.toThrow(/could not read Username/);
        const other = new URL(`${proxy}/it-proxy-other.git`);
        other.username = container.VIBEM_GIT_USER!;
        other.password = container.VIBEM_GIT_TOKEN!;
        await expect(g('ls-remote', other.toString())).rejects.toThrow(/not found|404/i);
        // The run ends: the proxy token is revoked.
        t.dispatcher.onExit(t.db.repos.runs.get(t.runId)!.node_id!, {
          type: 'run.exit',
          run_id: t.runId,
          outcome: 'succeeded',
          reason: 'done',
          exit_code: 0,
          oom: false,
          killed: false,
          at: new Date().toISOString(),
        });
        await expect(g('-C', 'w', 'fetch', '-q', 'origin')).rejects.toThrow();
      } finally {
        await app.close();
        await user.deleteRepo('it-proxy-other').catch(() => false);
        await user.deleteRepo(`${t.p.slug}-workspace`).catch(() => false);
        t.db.close();
      }
    },
    120_000,
  );

  it('integration pull_request and issue sync (task VM-21): run → PR, comments → task notes, merge → done, issue ⇄ task', async () => {
    const db = memoryDb();
    const events = new EventBus({ repos: db.repos, transaction: db.transaction });
    const tasks = new TaskService({ db, events });
    const gitFor = { forProject: () => git };
    const merges = new MergeService({ repos: db.repos, git, gitFor, tasks, events, uiUrl: () => null });
    const sync = new ProviderSync({ repos: db.repos, gitFor, tasks, events });
    const auth = (t: string) => ({ authorization: `token ${t}`, 'content-type': 'application/json' });
    const call = async (method: string, path: string, body?: unknown, t = token!) => {
      const res = await fetch(`${url}/api/v1/repos/${owner}/it-pr-lib${path}`, {
        method,
        headers: auth(t),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
    };
    try {
      await git.createRepo({ name: 'it-pr-lib' });
      await git.seedFiles({ repo: 'it-pr-lib', files: [{ path: 'a.txt', content: 'a\n' }], message: 'init' });
      const project = db.repos.projects.create({ slug: 'itpr', name: 'IT PR' });
      const repo = db.repos.repos.create({
        project_id: project.id,
        name: 'lib',
        role: 'code',
        remote: `${url}/${owner}/it-pr-lib.git`,
        provider_access: true,
        integration: 'pull_request',
        issue_sync: true,
      });
      const created = db.repos.tasks.create({
        project_id: project.id,
        title: 'Parser',
        acceptance: ['parses'],
      } as never);
      const task = db.repos.tasks.update(created.id, { status: 'review', handoff: 'vitest: 3 passed' })!;
      const r = db.repos.runs.create({
        project_id: project.id,
        mode: 'dev',
        provider: 'claude',
        model: 'm',
        effort: 'low',
        task_ids: [task.id],
      } as never);
      const branch = `vibem/run-${r.id}`;
      // The run's branch with one commit, pushed as the node would.
      const me = (await (await fetch(`${url}/api/v1/user`, { headers: auth(token!) })).json()) as { login: string };
      const dir = await mkdtemp(join(tmpdir(), 'vibem-gitea-pr-'));
      tmp.push(dir);
      const remote = new URL(`${url}/${owner}/it-pr-lib.git`);
      remote.username = me.login;
      remote.password = token!;
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
      const g = (...args: string[]) =>
        run('git', ['-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', ...args], { cwd: dir, env });
      await g('clone', '-q', remote.toString(), '.');
      await g('checkout', '-q', '-b', branch);
      await writeFile(join(dir, 'parser.txt'), 'parser\n');
      await g('add', 'parser.txt');
      await g('commit', '-qm', `feat: parser (${task.key})`);
      await g('push', '-q', 'origin', `${branch}:${branch}`);
      const ended = db.repos.runs.update(r.id, {
        status: 'succeeded',
        branches: { lib: branch },
        commits: [{ repo: 'lib', sha: 'x', message: 'feat' }],
      } as never) as Run;

      // The run's result opens a pull request; main is untouched and the task waits for it.
      const [m] = await merges.afterRun(ended);
      expect(m?.result.status).toBe('pr_opened');
      const number = (m!.result as { number: number }).number;
      const pr = await call('GET', `/pulls/${number}`);
      expect(pr.body).toMatchObject({ state: 'open', title: `${task.key}: Parser` });
      expect(String(pr.body.body)).toContain('vitest: 3 passed');
      expect(db.repos.tasks.get(task.id)?.status).toBe('waiting');
      const raw = await fetch(`${url}/api/v1/repos/${owner}/it-pr-lib/raw/parser.txt?ref=main`, {
        headers: auth(token!),
      });
      expect(raw.status).toBe(404);

      // A conversation comment and a review by another user come back as task notes.
      expect((await call('POST', `/issues/${number}/comments`, { body: 'Looks good, one nit' })).status).toBe(201);
      if (userToken) {
        await call('PUT', '/collaborators/vibem-user', { permission: 'write' });
        const review = await call(
          'POST',
          `/pulls/${number}/reviews`,
          { body: 'Name it parse()', event: 'COMMENT' },
          userToken,
        );
        expect(review.status).toBe(200);
      }
      const first = await sync.syncProject(project.id);
      expect(first.errors).toEqual([]);
      expect(first.comments).toBe(userToken ? 2 : 1);
      const noted = db.repos.tasks.get(task.id)!;
      expect(noted.handoff).toContain(`## Review comments on pull request #${number}`);
      expect(noted.handoff).toContain(`**${me.login}**: Looks good, one nit`);
      if (userToken) expect(noted.handoff).toContain('**vibem-user**: Name it parse()');
      expect(db.repos.events.list({ type: 'git.comment' }).every((e) => e.task_id === task.id)).toBe(true);

      // Merging the pull request in Gitea closes the task.
      const deadline = Date.now() + 30_000;
      let merged = 0;
      while (Date.now() < deadline) {
        merged = (await call('POST', `/pulls/${number}/merge`, { Do: 'merge' })).status;
        if (merged < 300) break;
        await new Promise((res) => setTimeout(res, 500));
      }
      expect(merged).toBeLessThan(300);
      const after = await sync.syncProject(project.id);
      expect(after).toMatchObject({ merged: 1, tasks_done: 1, errors: [] });
      expect(db.repos.tasks.get(task.id)?.status).toBe('done');
      expect(db.repos.gitLinks.find(repo.id, 'pull_request', number)?.state).toBe('merged');

      // An issue created in Gitea becomes a task (labels mapped); finishing the task closes the issue.
      const label = await call('POST', '/labels', { name: 'bug', color: '#ee0701' });
      const issue = await call('POST', '/issues', {
        title: 'Crash on empty input',
        body: 'Steps: run it with ""',
        labels: [label.body.id],
      });
      expect(issue.status).toBe(201);
      const synced = await sync.syncProject(project.id);
      expect(synced).toMatchObject({ tasks_created: 1, errors: [] });
      const link = db.repos.gitLinks.find(repo.id, 'issue', issue.body.number as number)!;
      const fromIssue = db.repos.tasks.get(link.task_ids[0]!)!;
      expect(fromIssue).toMatchObject({ title: 'Crash on empty input', type: 'bug', source: 'external:gitea' });
      expect(fromIssue.description).toContain(String(issue.body.html_url));
      db.repos.tasks.update(fromIssue.id, { status: 'done', handoff: 'Fixed.' });
      expect((await sync.syncProject(project.id)).issues_closed).toBe(1);
      const closed = await call('GET', `/issues/${issue.body.number as number}`);
      expect(closed.body.state).toBe('closed');
      const comments = await call('GET', `/issues/${issue.body.number as number}/comments`);
      expect(JSON.stringify(comments.body)).toContain(`${fromIssue.key} is done in VibeMachine`);
      // VibeMachine's own comment is never read back as a note.
      expect((await sync.syncProject(project.id)).comments).toBe(0);
    } finally {
      db.close();
      await git.deleteRepo('it-pr-lib');
    }
  }, 120_000);

  it.skipIf(!process.env.VIBEM_IT_GITEA_CALLBACK_HOST)(
    'webhooks (tasks VM-14, VM-784): installed on the repos; a new issue arrives as a task at once, a push as repo.pushed, a failed status as a bug task',
    async () => {
      const mdb = memoryDb();
      const tokens = new TokenService({ repos: mdb.repos });
      const ownerToken = tokens.create({ scope: 'owner' }).secret;
      const port = await freeTestPort();
      const app = await buildApp({
        env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_MASTER_KEY: 'w'.repeat(64) }),
        logger: pino({ level: 'silent' }),
        db: mdb,
        tokens,
        git,
      });
      const inject = async (method: 'POST' | 'PATCH', path: string, payload: object) => {
        const res = await app.inject({
          method,
          url: `/api/v1${path}`,
          headers: { authorization: `Bearer ${ownerToken}` },
          payload,
        });
        return { status: res.statusCode, body: res.json() as Record<string, unknown> };
      };
      try {
        await app.listen({ host: '0.0.0.0', port });
        const created = await inject('POST', '/projects', {
          name: 'IT Hooks',
          repos: [{ name: 'code', issue_sync: true }],
        });
        expect(created.status).toBe(201);
        const projectId = created.body.id as string;
        const installed = await inject('POST', '/projects/it-hooks/git/webhooks', {
          base_url: `http://${process.env.VIBEM_IT_GITEA_CALLBACK_HOST}:${port}`,
        });
        expect(installed.status).toBe(200);
        const repos = installed.body.repos as { repo: string; status: string; events: string[] }[];
        expect(repos.map((r) => [r.repo, r.status])).toEqual([
          ['workspace', 'created'],
          ['code', 'created'],
        ]);
        const events = repos[1]!.events;
        expect(events).toContain('issues');
        const gitea = async (method: string, path: string, body?: unknown) => {
          const res = await fetch(`${url}/api/v1/repos/${owner}/it-hooks-code${path}`, {
            method,
            headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return (await res.json()) as Record<string, unknown>;
        };
        // No polling here (git.poll_minutes is never reached): only the webhook can bring the issue in.
        await gitea('POST', '/issues', { title: 'Hooked issue', body: 'from a webhook' });
        await vi.waitFor(
          () => expect(mdb.repos.tasks.list(projectId).some((t) => t.title === 'Hooked issue')).toBe(true),
          { timeout: 30_000, interval: 250 },
        );
        // A push from outside (here the provider API, as a user's push would) publishes repo.pushed (VM-784).
        expect(events).toContain('push');
        await git.seedFiles({ repo: 'it-hooks-code', files: [{ path: 'a.txt', content: 'a' }], message: 'init' });
        await vi.waitFor(
          () =>
            expect(
              mdb.repos.events
                .list({ type: 'repo.pushed', project_id: projectId })
                .map((e) => (e.data as { repo: string; branch: string }).branch),
            ).toContain('main'),
          { timeout: 30_000, interval: 250 },
        );
        // Gitea sends commit-status webhooks from 1.23 on (1.22 accepts the event name and never delivers it). Forgejo
        // (`11.0.1+gitea-1.22.0`, VM-829) counts as the Gitea version it names.
        const version = ((await (await fetch(`${url}/api/v1/version`)).json()) as { version: string }).version;
        const compat = /\+gitea-(\d[\d.]*)/.exec(version)?.[1] ?? version;
        const [major, minor] = compat.split('.').map(Number);
        if (events.includes('status') && (major! > 1 || minor! >= 23)) {
          const branch = await gitea('GET', '/branches/main');
          const sha = (branch.commit as { id: string }).id;
          await gitea('POST', `/statuses/${sha}`, {
            state: 'failure',
            context: 'ci/it',
            target_url: 'https://ci.example.com/run/1',
            description: 'tests failed',
          });
          await vi.waitFor(
            () =>
              expect(
                mdb.repos.tasks.list(projectId).find((t) => t.title === 'CI failed: ci/it on main (code)')?.type,
              ).toBe('bug'),
            { timeout: 30_000, interval: 250 },
          );
        }
      } finally {
        await app.close();
        mdb.close();
        await git.deleteRepo('it-hooks-workspace');
        await git.deleteRepo('it-hooks-code');
      }
    },
    90_000,
  );

  it('rejects a wrong admin token', async () => {
    const bad = giteaViaAdapter({ url: baseUrl, owner, token: () => 'not-a-token' });
    await expect(bad.getRepo('x')).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
