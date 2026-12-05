// Repo `integration` / `issue_sync` validation and the git-link routes (SPEC §17.13, task VM-21) through the API.
import type { GitLink, GitSyncReport, Project, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/fake.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let git: FakeGitProvider;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git,
  });
  const res = await call<Project>('POST', '/projects', {
    name: 'Shop',
    repos: [
      { name: 'ws', role: 'workspace' },
      { name: 'code', role: 'code' },
    ],
  });
  expect(res.status).toBe(201);
  project = res.body;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('repo integration and issue sync (task VM-21)', () => {
  it('defaults to direct without issue sync', async () => {
    const r = await call<Repo>('GET', '/projects/shop/repos/code');
    expect(r.body).toMatchObject({ integration: 'direct', issue_sync: false });
  });

  it('pull_request and issue_sync need a provider with pull requests', async () => {
    const refused = await call<{ error: { code: string; message: string } }>('PATCH', '/projects/shop/repos/code', {
      integration: 'pull_request',
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain('needs a git provider with pull requests');
    expect((await call('PATCH', '/projects/shop/repos/code', { issue_sync: true })).status).toBe(400);
    // Unrelated changes of a repo stay possible.
    expect((await call('PATCH', '/projects/shop/repos/code', { merge_to: 'develop' })).status).toBe(200);

    git.capabilities.pullRequests = true;
    const ok = await call<Repo>('PATCH', '/projects/shop/repos/code', {
      integration: 'pull_request',
      issue_sync: true,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ integration: 'pull_request', issue_sync: true });
    expect((await call('PATCH', '/projects/shop/repos/code', { integration: 'sideways' })).status).toBe(400);
  });

  it('refuses them on ssh remotes', async () => {
    git.capabilities.pullRequests = true;
    const res = await call('POST', '/projects/shop/repos', {
      name: 'ext',
      remote: 'git@git.example.com:me/ext.git',
      integration: 'pull_request',
    });
    expect(res.status).toBe(400);
  });

  it('lists git links and syncs on demand', async () => {
    git.capabilities.pullRequests = true;
    expect((await call('PATCH', '/projects/shop/repos/code', { issue_sync: true })).status).toBe(200);
    const code = mdb.repos.repos.getByName(project.id, 'code')!;
    const remote = code.remote
      .split('/')
      .pop()!
      .replace(/\.git$/, '');
    git.addIssue(remote, { title: 'Broken checkout', labels: ['bug'] });
    const report = await call<GitSyncReport>('POST', '/projects/shop/git/sync');
    expect(report.status).toBe(200);
    expect(report.body).toMatchObject({ issues: 1, tasks_created: 1, errors: [] });
    const links = await call<{ items: GitLink[] }>('GET', '/projects/shop/git-links?filter[kind]=issue');
    expect(links.status).toBe(200);
    expect(links.body.items).toHaveLength(1);
    expect(links.body.items[0]).toMatchObject({ kind: 'issue', state: 'open', repo_id: code.id });
    const task = mdb.repos.tasks.get(links.body.items[0]!.task_ids[0]!)!;
    expect(task).toMatchObject({ title: 'Broken checkout', type: 'bug' });
    // The task page asks for the links of one task (VM-775).
    const ofTask = await call<{ items: GitLink[] }>('GET', `/projects/shop/git-links?filter[task_ids]=${task.id}`);
    expect(ofTask.body.items.map((l) => l.number)).toEqual([links.body.items[0]!.number]);
    const other = await call<{ items: GitLink[] }>(
      'GET',
      '/projects/shop/git-links?filter[task_ids]=01ARZ3NDEKTSV4RRFFQ69G5FAV',
    );
    expect(other.body.items).toEqual([]);
    expect(
      (await call<{ items: GitLink[] }>('GET', '/projects/shop/git-links?filter[kind]=pull_request')).body.items,
    ).toEqual([]);
  });
});
