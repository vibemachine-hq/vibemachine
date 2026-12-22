// VM-2222: a project import drops each repo's `integration` and `issue_sync`: a repo that stays on its remote and works
// through pull requests arrives as `direct`, so the next run's work is merged straight into `merge_to` without the
// review of a pull request, and issue sync stops. No note says so.
// Expected (SPEC §17.16): "external remotes stay", and the issue links of kept repos travel because "else the issue
// intake would take their open issues again as new tasks", which presumes that issue sync goes on.
// Three ways: the target has the provider, the target gets it later (`move-git`), and one provider without a service.
import type { Project, ProjectArchive, ProjectImportResult, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  git: FakeGitProvider;
  call: <T = Record<string, unknown>>(
    m: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}
/** A provider with pull requests, as Gitea or GitHub: one server that both masters can reach. */
function forge(): FakeGitProvider {
  const git = Object.assign(new FakeGitProvider(), { name: 'forge' });
  Object.assign(git.capabilities, { pullRequests: true });
  return git;
}
/** Master with one fixed provider, or (`registry`) with the providers registered there, as in production. */
async function master(registry?: ExtensionRegistry, db: MasterDatabase = memoryDb()): Promise<Master> {
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  // A provider with pull requests, as Gitea or GitHub.
  const git = Object.assign(new FakeGitProvider(), { name: 'gitea' });
  Object.assign(git.capabilities, { pullRequests: true });
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    ...(registry ? { extensions: registry } : { git }),
  });
  const call: Master['call'] = async (method, url, payload) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { db, app, git, call };
}

const open: Master[] = [];
const start = async (registry?: ExtensionRegistry, db?: MasterDatabase) => {
  const m = await master(registry, db);
  open.push(m);
  return m;
};
let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await start();
  dst = await start();
});
afterEach(async () => {
  for (const m of open.splice(0)) {
    await m.app.close();
    m.db.close();
  }
});

const MODE = { integration: 'pull_request', issue_sync: true } as const;
const modeOf = (r: Repo) => ({ integration: r.integration, issue_sync: r.issue_sync });
/** A project on `from`'s provider "forge" whose code repo works through pull requests, and its archive. */
async function onForge(from: Master): Promise<{ repo: Repo; archive: ProjectArchive }> {
  const made = await from.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH', git_provider: 'forge' });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const code = from.db.repos.repos.list(made.body.id).find((r) => r.role === 'workspace')!;
  expect(code.provider_access).toBe(true);
  const set = await from.call<Repo>('PATCH', `/projects/${made.body.slug}/repos/${code.name}`, MODE);
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  const archive = (await from.call<ProjectArchive>('GET', `/projects/${made.body.slug}/export`)).body;
  return { repo: set.body, archive };
}

describe('VM-2222 repo settings over export and import', () => {
  it('the target has the same git provider: the connected repo keeps its pull request mode and issue sync', async () => {
    const server = forge();
    const { repo, archive } = await onForge(await start(new ExtensionRegistry().register('git', server)));
    const target = await start(new ExtensionRegistry().register('git', server));
    const res = await target.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copy = target.db.repos.repos.getByName(res.body.project!.id, repo.name)!;
    // Control: the repo is the same one and connected with the provider's credential, so runs start at once.
    expect(copy).toMatchObject({ remote: repo.remote, provider_access: true });
    expect(modeOf(copy), `notes: ${res.body.notes.join(' | ')}`).toEqual(MODE);
  });

  it('the target gets the provider later: connecting the repos brings the mode back, or a note says it is gone', async () => {
    const server = forge();
    const { repo, archive } = await onForge(await start(new ExtensionRegistry().register('git', server)));
    const bare = await start(new ExtensionRegistry());
    const res = await bare.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const project = res.body.project!;
    expect(project.git_provider).toBe('forge');
    // The provider is set up now: the master comes back with it on the same database.
    await bare.app.close();
    open.splice(open.indexOf(bare), 1);
    const target = await start(new ExtensionRegistry().register('git', server), bare.db);
    const move = await target.call('POST', `/projects/${project.slug}/git-provider`, { provider: 'forge' });
    expect(move.status, JSON.stringify(move.body)).toBe(200);
    const copy = target.db.repos.repos.getByName(project.id, repo.name)!;
    expect(copy.provider_access).toBe(true);
    const told = res.body.notes.some((n) => /pull.request|issue.sync/i.test(n));
    expect({ ...modeOf(copy), told }, `notes: ${res.body.notes.join(' | ')}`).not.toEqual({
      integration: 'direct',
      issue_sync: false,
      told: false,
    });
  });

  it('a kept repo in pull request mode with issue sync stays that way', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const code = src.db.repos.repos.list(p.id).find((r) => r.role === 'workspace')!;
    const set = await src.call<Repo>('PATCH', `/projects/${p.slug}/repos/${code.name}`, {
      integration: 'pull_request',
      issue_sync: true,
      merge_to: 'develop',
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
    expect(archive.entities.repos[0]).toMatchObject({ integration: 'pull_request', issue_sync: true });

    const res = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.repos).toMatchObject([{ name: code.name, action: 'kept' }]);
    const copy = dst.db.repos.repos.getByName(res.body.project!.id, code.name)!;
    expect(copy.merge_to).toBe('develop'); // control: the other repo settings travel
    expect({ integration: copy.integration, issue_sync: copy.issue_sync }, `notes: ${res.body.notes.join(' | ')}`).toEqual({
      integration: 'pull_request',
      issue_sync: true,
    });
  });
});
