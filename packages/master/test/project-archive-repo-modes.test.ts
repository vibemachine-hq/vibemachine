// VM-2245 (bug hunt VM-2222): a project import dropped each repo's `integration` and `issue_sync`, so a repo that worked
// through pull requests arrived as `direct` and the next run's work was merged without a review; no note said so.
// SPEC §17.16: both stay where they can work, also with a git provider that is added later; else a note names them.
import type { Project, ProjectArchive, ProjectImportResult, Repo } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { repoModes } from '../src/projects/import.js';
import { memoryDb } from './db.js';
import { ExtensionRegistry } from '@vibem/shared';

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

describe('repo modes over export and import', () => {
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
    expect(
      { integration: copy.integration, issue_sync: copy.issue_sync },
      `notes: ${res.body.notes.join(' | ')}`,
    ).toEqual({
      integration: 'pull_request',
      issue_sync: true,
    });
  });

  it('a target where the mode cannot work says so, in the dry run too', async () => {
    const { repo, archive } = await onForge(await start(new ExtensionRegistry().register('git', forge())));
    // The provider of that name here has no pull requests.
    const plain = Object.assign(new FakeGitProvider(), { name: 'forge' });
    const target = await start(new ExtensionRegistry().register('git', plain));
    for (const dry_run of [true, false]) {
      const res = await target.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run });
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      const text = res.body.notes.join('\n');
      expect(text).toContain(`repo ${repo.name}: pull request mode is off here`);
      expect(text).toContain(`repo ${repo.name}: issue sync is off here`);
      if (dry_run) continue;
      const copy = target.db.repos.repos.getByName(res.body.project!.id, repo.name)!;
      expect(modeOf(copy)).toEqual({ integration: 'direct', issue_sync: false });
    }
  });
});

describe('repoModes', () => {
  const row = { name: 'app', integration: 'pull_request', issue_sync: true };
  const at = (action: 'kept' | 'remote' | 'provisioned', extra: object = {}) => ({
    row: { ...row, ...extra },
    input: { name: 'app', role: 'code' as const, remote: 'https://git.example.com/a/app.git' },
    action,
  });
  const git = Object.assign(forge(), { listIssues: () => Promise.resolve([]) });

  it('another remote keeps the pull request mode, never issue sync', () => {
    const out = repoModes(at('remote'), git, false);
    expect(out.set).toEqual({ integration: 'pull_request' });
    expect(out.notes).toEqual([expect.stringContaining('issue sync is off here (the repo has another remote)')]);
  });

  it('nothing stays on a repo provisioned anew, one no provider hosts, or one with its own credential', () => {
    for (const out of [
      repoModes(at('provisioned'), git, true),
      repoModes(at('kept'), git, false, { access: false }),
      repoModes(at('kept', { credential: 'TOKEN' }), git, false),
    ]) {
      expect(out.set).toEqual({});
      expect(out.notes).toHaveLength(2);
    }
  });

  it('with an issue tracker, issue sync stays on a kept repo whatever hosts it, not the pull request mode (VM-2873)', () => {
    for (const out of [
      repoModes(at('kept'), undefined, false, { tracker: true }),
      repoModes(at('kept', { credential: 'TOKEN' }), git, false, { access: false, tracker: true }),
    ]) {
      expect(out.set).toEqual({ issue_sync: true });
      expect(out.notes).toEqual([expect.stringContaining('pull request mode is off here')]);
    }
    expect(repoModes(at('remote'), git, false, { tracker: true }).set).toEqual({ integration: 'pull_request' });
  });

  it('a provider that lists no issues keeps the pull request mode; a direct repo needs no note', () => {
    const noIssues = { name: 'bitbucket', capabilities: git.capabilities };
    expect(repoModes(at('kept'), noIssues, false).set).toEqual({ integration: 'pull_request' });
    expect(repoModes(at('kept', { integration: 'direct', issue_sync: false }), git, false)).toEqual({
      set: {},
      notes: [],
    });
  });
});
