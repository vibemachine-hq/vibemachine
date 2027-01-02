// A project moves from a real Gitea to a real Forgejo that is only an integration (VM-3178), with its repos re-pointed by
// hand before the move (a remote and a credential of their own). Everything after it runs on the master's own services:
// clone and push with the run's credentials, merge, pull request, issue sync, branch protection, webhooks, default host.
//
//   node scripts/it-services.mjs run gitea forgejo -- pnpm vitest run packages/master/test/git-move.it.test.ts
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '@vibem/shared';
import { gitCredentials, remoteCredentials } from '../../node/src/runs.js';
import { nodeCredentials } from '../../node/src/workspace.js';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeRunDispatcher } from '../src/runs/dispatch.js';
import { memoryDb } from './db.js';
import { freeTestPort } from './ports.js';

const run = promisify(execFile);
const service = (name: 'GITEA' | 'FORGEJO') => ({
  url: process.env[`VIBEM_IT_${name}_URL`] ?? '',
  token: process.env[`VIBEM_IT_${name}_TOKEN`] ?? '',
  userToken: process.env[`VIBEM_IT_${name}_USER_TOKEN`] ?? '',
  org: process.env[`VIBEM_IT_${name}_OWNER`] ?? 'vibem-it',
});
const gitea = service('GITEA');
const forgejo = service('FORGEJO');
const callback = process.env.VIBEM_IT_FORGEJO_CALLBACK_HOST;
const WAIT = { timeout: 30_000, interval: 250 };

describe.skipIf(!gitea.url || !forgejo.url)('a project moves from Gitea to a Forgejo integration (VM-3178)', () => {
  const tmp: string[] = [];
  let db: MasterDatabase;
  let app: FastifyInstance;
  let tokens: TokenService;
  let ownerToken: string;
  let port: number;

  const scratch = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-git-move-'));
    tmp.push(dir);
    return dir;
  };
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const git = (...args: string[]) =>
    run('git', ['-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', ...args], { env });
  const withToken = (remote: string, token: string) => {
    const u = new URL(remote);
    u.username = 'it';
    u.password = token;
    return u.toString();
  };
  const master = async (method: string, path: string, payload?: object, token = ownerToken) => {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
  };
  const ok = async (method: string, path: string, payload?: object) => {
    const r = await master(method, path, payload);
    expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBeLessThan(300);
    return r.body;
  };
  /** The Forgejo API, as its site admin unless told otherwise. */
  const forge = async (method: string, path: string, body?: object, auth = forgejo.token) => {
    const res = await fetch(`${forgejo.url}/api/v1${path}`, {
      method,
      headers: { authorization: `token ${auth}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any }; // eslint-disable-line
  };

  beforeEach(async () => {
    db = memoryDb();
    tokens = new TokenService({ repos: db.repos });
    ownerToken = tokens.create({ scope: 'owner' }).secret;
    port = await freeTestPort();
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_MASTER_KEY: 'm'.repeat(64) }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
    });
    await app.listen({ host: '0.0.0.0', port });
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });
  afterAll(async () => {
    for (const d of tmp) await rm(d, { recursive: true, force: true });
  });

  /** A run of the project and what its node would clone and push each repo with. */
  const startRun = async (projectId: string, taskIds: string[] = []) => {
    const node =
      db.repos.nodes.list()[0] ?? db.repos.nodes.create({ name: 'n', url: 'http://n', arch: 'amd64' } as never);
    const dispatcher = new NodeRunDispatcher({
      repos: db.repos,
      nodes: { startRun: () => Promise.resolve(), stopRun: () => Promise.resolve(true) },
      runs: { end: () => undefined } as never,
      tokens,
      git: app.git,
      gitFor: app.projectGit,
    });
    const r = db.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      node_id: node.id,
      task_ids: taskIds,
    } as never) as Run;
    await dispatcher.start(r);
    const session = dispatcher.sessionEnv({ id: r.id, project_id: projectId, node_id: node.id });
    const credentials = (name: string) => {
      const c = remoteCredentials(session)[name] ?? gitCredentials(session);
      if (!c) throw new Error(`no credential for ${name}: ${Object.keys(session).join(', ')}`);
      return nodeCredentials(c);
    };
    return { run: r, session, credentials, branch: `vibem/run-${r.id}` };
  };

  const scenario = async (kind: 'admin' | 'regular') => {
    const admin = kind === 'admin';
    const owner = admin ? forgejo.org : 'vibem-user';
    const token = admin ? forgejo.token : forgejo.userToken;
    const slug = `it-move-${kind}`;
    const names = ['workspace', 'code'];
    const cleanup: [string, string, string][] = [];
    try {
      await ok('POST', '/integrations', {
        name: 'home-gitea',
        provider: 'gitea',
        url: gitea.url,
        settings: { owner: gitea.org },
        auth: { method: 'token', secret: { value: gitea.token } },
      });
      const host = await ok('POST', '/integrations', {
        name: 'codehost',
        provider: 'forgejo',
        url: forgejo.url,
        ...(admin ? { settings: { owner } } : {}),
        auth: { method: 'token', secret: { value: token } },
      });
      const project = await ok('POST', '/projects', {
        name: slug,
        git_provider: 'home-gitea',
        repos: [{ name: 'code', default_branch: 'main' }],
      });
      for (const n of names) cleanup.push([gitea.url, gitea.token, `${gitea.org}/${slug}-${n}`]);
      const rows = () => db.repos.repos.list(project.id);
      const row = (name: string) => rows().find((r) => r.name === name)!;
      // The empty code repo gets a commit on Gitea, as a project in use has.
      const seed = await scratch();
      await git('init', '-q', '-b', 'main', seed);
      await writeFile(join(seed, 'a.txt'), 'a\n');
      await git('-C', seed, 'add', '.');
      await git('-C', seed, 'commit', '-qm', 'init');
      await git('-C', seed, 'push', '-q', withToken(row('code').remote, gitea.token), 'main');

      // By hand: the repos on Forgejo with the whole history, the role first, then each remote with a credential.
      await ok('POST', '/secrets', { name: 'OWN_FORGEJO', value: token });
      await ok('PATCH', `/projects/${project.id}/config`, { integrations: { roles: { repo_host: 'codehost' } } });
      for (const n of names) {
        const repo = `${slug}-${n}`;
        const created = await forge('POST', admin ? `/orgs/${owner}/repos` : `/admin/users/${owner}/repos`, {
          name: repo,
          private: true,
          default_branch: 'main',
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        cleanup.push([forgejo.url, forgejo.token, `${owner}/${repo}`]);
        const mirror = await scratch();
        await git('clone', '-q', '--mirror', withToken(row(n).remote, gitea.token), mirror);
        const remote = `${forgejo.url}/${owner}/${repo}.git`;
        await git('-C', mirror, 'push', '-q', withToken(remote, token), '+refs/heads/*:refs/heads/*');
        await ok('PATCH', `/projects/${slug}/repos/${n}`, { remote, credential: 'OWN_FORGEJO' });
        expect(row(n)).toMatchObject({ remote, provider_access: false, credential: 'OWN_FORGEJO' });
      }

      // The controller's dry run, then the owner's move.
      const controller = tokens.create({ scope: `controller:${project.id}` }).secret;
      const dry = await master(
        'POST',
        `/projects/${slug}/git-provider`,
        { provider: 'codehost', dry_run: true },
        controller,
      );
      expect(dry.status, JSON.stringify(dry.body)).toBe(200);
      expect(dry.body.blocking).toEqual([]);
      expect(dry.body.repos.map((r: { hosted: boolean }) => r.hosted)).toEqual([true, true]);
      await ok('POST', `/projects/${slug}/git-provider`, { provider: 'codehost' });
      expect(db.repos.projects.get(project.id)?.git_provider).toBe('codehost');
      for (const n of names) expect(row(n)).toMatchObject({ provider_access: true, credential: null });

      // Branch protection, set by the move in the background.
      for (const n of names) {
        await vi.waitFor(async () => {
          const rules = await forge('GET', `/repos/${owner}/${slug}-${n}/branch_protections`);
          expect(rules.body.map((b: { rule_name: string }) => b.rule_name)).toContain('main');
        }, WAIT);
      }

      // The run clones and pushes its branch with the host's access; the workspace merges, the code repo gets a PR.
      await ok('PATCH', `/projects/${slug}/repos/code`, { integration: 'pull_request', issue_sync: true });
      const created = db.repos.tasks.create({ project_id: project.id, title: 'Parser' } as never);
      db.repos.tasks.update(created.id, { status: 'review', handoff: 'done' });
      const r = await startRun(project.id, [created.id]);
      expect(Boolean(r.session.VIBEM_GIT_PUSH_TOKEN)).toBe(admin); // per-run tokens need a site admin's token
      expect(JSON.stringify(r.session)).not.toContain(gitea.token);
      if (admin) expect(JSON.stringify(r.session)).not.toContain(token);
      for (const n of names) {
        const dir = await scratch();
        const { args, env: auth } = r.credentials(n);
        const g = (...a: string[]) =>
          run('git', [...args, '-c', 'user.name=it', '-c', 'user.email=it@vibemachine.invalid', '-C', dir, ...a], {
            env: { ...env, ...auth },
          });
        await g('clone', '-q', row(n).remote, '.');
        await g('checkout', '-q', '-b', r.branch);
        await writeFile(join(dir, 'run.txt'), `${n}\n`);
        await g('add', '.');
        await g('commit', '-qm', `feat: run (${created.key})`);
        await g('push', '-q', 'origin', r.branch);
        if (admin) await expect(g('push', '-q', 'origin', `${r.branch}:main`)).rejects.toThrow(/protected/i);
      }
      const ended = db.repos.runs.update(r.run.id, {
        status: 'succeeded',
        branches: Object.fromEntries(names.map((n) => [n, r.branch])),
        commits: names.map((n) => ({ repo: n, sha: 'x', message: 'feat' })),
      } as never) as Run;
      const merges = await app.runMerges!.afterRun(ended);
      const status = Object.fromEntries(merges.map((m) => [m.repo, m.result]));
      expect(status.workspace, JSON.stringify(merges)).toMatchObject({ status: 'fast_forward' });
      expect(status.code, JSON.stringify(merges)).toMatchObject({ status: 'pr_opened' });
      const number = (status.code as { number: number }).number;
      const code = `/repos/${owner}/${slug}-code`;
      expect((await forge('GET', `/repos/${owner}/${slug}-workspace/contents/run.txt?ref=main`)).status).toBe(200);
      expect((await forge('GET', `${code}/pulls/${number}`)).body).toMatchObject({ state: 'open' });
      await vi.waitFor(async () => {
        // The protection lets only the integration's user merge, not even the site admin.
        const merged = await forge('POST', `${code}/pulls/${number}/merge`, { Do: 'merge' }, token);
        expect(merged.status, JSON.stringify(merged.body)).toBeLessThan(300);
      }, WAIT);
      expect(await ok('POST', `/projects/${slug}/git/sync`)).toMatchObject({ merged: 1, errors: [] });
      expect(db.repos.tasks.get(created.id)?.status).toBe('done');

      // Webhooks: a new issue arrives as a task without a poll.
      if (callback) {
        const hooks = await ok('POST', `/projects/${slug}/git/webhooks`, { base_url: `http://${callback}:${port}` });
        expect(hooks.repos.map((h: { status: string }) => h.status)).toEqual(['created', 'created']);
        expect((await forge('POST', `${code}/issues`, { title: 'Hooked issue' }, token)).status).toBe(201);
        await vi.waitFor(
          () => expect(db.repos.tasks.list(project.id).map((t) => t.title)).toContain('Hooked issue'),
          WAIT,
        );
      }

      // The default host of new projects.
      await ok('POST', '/git/providers/codehost/default');
      const fresh = await ok('POST', '/projects', { name: `${slug}-new` });
      cleanup.push([forgejo.url, forgejo.token, `${owner}/${slug}-new-workspace`]);
      expect(fresh.git_provider).toBe('codehost');
      expect((await forge('GET', `/repos/${owner}/${slug}-new-workspace`)).status).toBe(200);
      expect((await master('DELETE', `/integrations/${host.id}`)).status).toBe(409);
    } finally {
      for (const [base, auth, repo] of cleanup) {
        await fetch(`${base}/api/v1/repos/${repo}`, { method: 'DELETE', headers: { authorization: `token ${auth}` } });
      }
    }
  };

  it('with an admin token: per-run tokens of the new host', () => scenario('admin'), 120_000);
  it("with a regular user's token: the node pushes with the integration's", () => scenario('regular'), 120_000);
});
