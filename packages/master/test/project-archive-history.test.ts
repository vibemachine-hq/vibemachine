// Repo history in project archives (task VM-774): `?repos` adds a git bundle per provider-hosted repo; import pushes it
// into the repo provisioned for it instead of the template seed. Real git over local bare repos that stand in for the
// fake provider's `http://git.fake/...` remotes (one directory per master).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { hostGitExec, type GitExec } from '../src/git/mirrors.js';
import { RepoHistory } from '../src/projects/history.js';
import { memoryDb } from './db.js';

const FAKE = /^http:\/\/git\.fake\/(.+)$/;

/** Host git with `http://git.fake/<path>` mapped to bare repos under `root` (created on first use). */
function localExec(root: string): GitExec {
  return (args, env) =>
    hostGitExec(
      [
        '-c',
        'protocol.file.allow=always',
        ...args.map((a) => {
          const m = FAKE.exec(a);
          if (!m) return a;
          const path = join(root, m[1]!);
          mkdirSync(path, { recursive: true });
          execFileSync('git', ['init', '--quiet', '--bare', path]);
          return path;
        }),
      ],
      env,
    );
}

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  git: FakeGitProvider;
  root: string;
  call: <T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}

const tmp = mkdtempSync(join(tmpdir(), 'vibem-history-it-'));
let n = 0;

async function master(maxBytes?: number, kind = 'builtin'): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const git = new FakeGitProvider();
  // The provider's kind (VM-1519): only the built-in git's repos travel as bundles.
  (git as { name: string }).name = kind;
  const root = join(tmp, `m${++n}`);
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git,
    repoHistory: new RepoHistory({
      gitFor: { forProject: () => git },
      exec: localExec(root),
      allowRemote: () => true,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }),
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
  return { db, app, git, root, call };
}

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();

/** The bare repo standing in for a repo's remote. */
const barePath = (m: Master, remote: string) => join(m.root, FAKE.exec(remote)![1]!);

let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await master();
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

/** A project whose workspace repo has main, a feature branch and a tag. */
async function seed(): Promise<{ project: Project; main: string }> {
  const project = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
  const remote = src.db.repos.repos.getByName(project.id, 'workspace')!.remote;
  const bare = barePath(src, remote);
  mkdirSync(bare, { recursive: true });
  sh(bare, 'init', '--quiet', '--bare');
  const work = mkdtempSync(join(tmp, 'work-'));
  sh(work, 'init', '--quiet', '-b', 'main');
  sh(work, 'commit', '--quiet', '--allow-empty', '-m', 'first');
  sh(work, 'tag', 'v1');
  sh(work, 'checkout', '--quiet', '-b', 'feature');
  sh(work, 'commit', '--quiet', '--allow-empty', '-m', 'feature work');
  sh(work, 'checkout', '--quiet', 'main');
  sh(work, 'commit', '--quiet', '--allow-empty', '-m', 'second');
  sh(work, 'push', '--quiet', bare, 'main', 'feature', 'v1');
  return { project, main: sh(work, 'rev-parse', 'main') };
}

describe('project archives with repo history (VM-774)', () => {
  it('exports the workspace history as a bundle and pushes it into the new repo instead of the seed', async () => {
    const { main } = await seed();
    const plain = (await src.call<ProjectArchive>('GET', '/projects/shop/export')).body;
    expect(plain.git_bundles).toBeUndefined();

    const res = await src.call<ProjectArchive>('GET', '/projects/shop/export?repos=true');
    expect(res.status).toBe(200);
    const archive = res.body;
    expect(archive.options.repos).toBe(true);
    expect(archive.counts.repo_history).toBe(1);
    expect(archive.git_bundles).toHaveLength(1);
    expect(archive.git_bundles![0]).toMatchObject({ repo: 'workspace' });
    expect(archive.git_bundles![0]!.refs.sort()).toEqual(['refs/heads/feature', 'refs/heads/main', 'refs/tags/v1']);

    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
    expect(dry.status).toBe(201);
    expect(dry.body.repos).toEqual([
      expect.objectContaining({ name: 'workspace', action: 'provisioned', history: true }),
    ]);
    expect(dst.git.repos.size).toBe(0);

    const done = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, name: 'Shop copy' });
    expect(done.status).toBe(201);
    const remote = done.body.repos[0]!.remote!;
    const bare = barePath(dst, remote);
    expect(sh(bare, 'rev-parse', 'refs/heads/main')).toBe(main);
    expect(sh(bare, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual([
      'refs/heads/feature',
      'refs/heads/main',
      'refs/tags/v1',
    ]);
    // No template seed on top of the history.
    expect(dst.git.calls.filter((c) => c.startsWith('seedFiles'))).toEqual([]);
  });

  it('an empty repo has no bundle and starts from the template; a linked remote keeps its own history', async () => {
    await src.call<Project>('POST', '/projects', { name: 'Empty', key_prefix: 'EM' });
    const archive = (await src.call<ProjectArchive>('GET', '/projects/empty/export?repos=true')).body;
    expect(archive.git_bundles).toEqual([]);
    const res = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
    expect(res.body.notes).toContain(
      'repo workspace: no history in the archive (it was empty); it starts from the template',
    );

    await seed();
    const full = (await src.call<ProjectArchive>('GET', '/projects/shop/export?repos=true')).body;
    const linked = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive: full,
      dry_run: true,
      remotes: { workspace: 'https://code.example.com/shop.git' },
    });
    expect(linked.body.repos[0]).not.toHaveProperty('history');
    expect(linked.body.notes).toContain(
      'repo workspace: the archived history is not pushed (the repo stays linked to its remote)',
    );
  });

  it('refuses a damaged bundle and history over the cap', async () => {
    await seed();
    const archive = (await src.call<ProjectArchive>('GET', '/projects/shop/export?repos=true')).body;
    const damaged = structuredClone(archive);
    damaged.git_bundles![0]!.data = Buffer.from('not a bundle').toString('base64');
    damaged.git_bundles![0]!.bytes = 12;
    const bad = await dst.call<{ error: { message: string } }>('POST', '/projects/import', { archive: damaged });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/git bundle of repo workspace is damaged/);
    const ghost = structuredClone(archive);
    ghost.git_bundles![0]!.repo = 'nope';
    expect((await dst.call('POST', '/projects/import', { archive: ghost })).status).toBe(400);
    expect(dst.db.repos.projects.list().filter((p) => !p.internal)).toHaveLength(0);

    const small = await master(10);
    try {
      const p = (await small.call<Project>('POST', '/projects', { name: 'Big', key_prefix: 'BG' })).body;
      const bare = barePath(small, small.db.repos.repos.getByName(p.id, 'workspace')!.remote);
      mkdirSync(bare, { recursive: true });
      sh(bare, 'init', '--quiet', '--bare');
      const work = mkdtempSync(join(tmp, 'work-'));
      sh(work, 'init', '--quiet', '-b', 'main');
      sh(work, 'commit', '--quiet', '--allow-empty', '-m', 'x');
      sh(work, 'push', '--quiet', bare, 'main');
      const res = await small.call<{ error: { message: string } }>('GET', '/projects/big/export?repos=true');
      expect(res.status).toBe(413);
      expect(res.body.error.message).toMatch(/repo history is more than .* MB \(at workspace\)/);
    } finally {
      await small.app.close();
      small.db.close();
    }
  });
});

describe('repos of an external git provider (VM-1519)', () => {
  for (const kind of ['github', 'gitea']) {
    it(`${kind}: no bundle even with repos; import connects them again by URL and names the missing provider`, async () => {
      const ext = await master(undefined, kind);
      try {
        const p = (await ext.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
        const remote = ext.db.repos.repos.getByName(p.id, 'workspace')!.remote;
        const bare = barePath(ext, remote);
        mkdirSync(bare, { recursive: true });
        sh(bare, 'init', '--quiet', '--bare');
        const work = mkdtempSync(join(tmp, 'work-'));
        sh(work, 'init', '--quiet', '-b', 'main');
        sh(work, 'commit', '--quiet', '--allow-empty', '-m', 'x');
        sh(work, 'push', '--quiet', bare, 'main');
        const archive = (await ext.call<ProjectArchive>('GET', '/projects/shop/export?repos=true')).body;
        expect(archive.source).toMatchObject({ git_provider: kind, git_provider_kind: kind });
        expect(archive.git_bundles).toEqual([]);
        expect(archive.counts.repo_history).toBe(0);

        const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
        expect(dry.status).toBe(201);
        expect(dry.body.repos).toEqual([{ name: 'workspace', role: 'workspace', action: 'kept', remote }]);
        expect(dry.body.missing_refs.git_providers).toEqual([kind]);
        expect(dry.body.notes.join('\n')).toContain(`git provider ${kind} (${kind}) is not on this master`);

        const done = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, name: 'Shop copy' });
        expect(done.status).toBe(201);
        expect(done.body.repos[0]).toMatchObject({ action: 'kept', remote });
        // The missing provider stays the project's (VM-1544): the project needs it until it exists here.
        expect(done.body.project?.git_provider).toBe(kind);
        // Nothing provisioned or seeded on this master's git.
        expect(dst.git.repos.size).toBe(0);
        expect(dst.git.calls.filter((c) => c.startsWith('seedFiles'))).toEqual([]);
      } finally {
        await ext.app.close();
        ext.db.close();
      }
    });
  }

  it('an older archive (no kind) of a Gitea project connects its repos by URL; its bundle is not pushed (VM-1545)', async () => {
    const ext = await master(undefined, 'home-gitea');
    try {
      await ext.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' });
      const archive = (await ext.call<ProjectArchive>('GET', '/projects/shop/export')).body;
      const remote = archive.entities.repos[0]!.remote as string;
      // As a master before VM-1519 wrote it: no kind, the provider-hosted repo bundled.
      const { git_provider_kind: _kind, ...source } = archive.source;
      const old = {
        ...archive,
        source,
        options: { ...archive.options, repos: true },
        git_bundles: [{ repo: 'workspace', refs: ['refs/heads/main'], bytes: 4, data: 'AAAA' }],
      };
      const plan = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive: old, dry_run: true });
      expect(plan.status).toBe(201);
      expect(plan.body.repos).toEqual([{ name: 'workspace', role: 'workspace', action: 'kept', remote }]);
      expect(plan.body.missing_refs.git_providers).toEqual(['home-gitea']);
      const notes = plan.body.notes.join('\n');
      expect(notes).toContain('older archive: workspace was hosted by home-gitea, not the built-in git');
      expect(notes).toContain('repo workspace: the archived history is not pushed');
    } finally {
      await ext.app.close();
      ext.db.close();
    }
  });

  it('the built-in kind is recorded and keeps the bundle path', async () => {
    await seed();
    const archive = (await src.call<ProjectArchive>('GET', '/projects/shop/export?repos=true')).body;
    expect(archive.source.git_provider_kind).toBe('builtin');
    expect(archive.git_bundles).toHaveLength(1);
    // An older archive (no kind) still provisions every provider-hosted repo.
    const { git_provider_kind: _kind, ...source } = archive.source;
    const old = await dst.call<ProjectImportResult>('POST', '/projects/import', {
      archive: { ...archive, source },
      dry_run: true,
    });
    expect(old.body.repos[0]).toMatchObject({ action: 'provisioned', history: true });
  });
});

process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

describe('the same external provider on the new master (VM-1519)', () => {
  it('connects the repos with the integration of that name', async () => {
    const { ProjectImporter } = await import('../src/projects/import.js');
    const ext = await master(undefined, 'github');
    try {
      await ext.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' });
      const archive = (await ext.call<ProjectArchive>('GET', '/projects/shop/export?repos=true')).body;
      const importer = new ProjectImporter({
        db: dst.db,
        projects: { create: () => Promise.reject(new Error('dry run creates nothing')) },
        newId: () => 'x',
        gitProviders: { get: (name: string) => (name === 'github' ? {} : undefined) },
      });
      const plan = await importer.import({ archive, dry_run: true }, 'owner');
      expect(plan.repos[0]).toMatchObject({ action: 'kept' });
      expect(plan.missing_refs.git_providers).toBeUndefined();
      expect(plan.notes).toContain(
        'git provider github (github): its repos are connected again with the provider of that name here',
      );
    } finally {
      await ext.app.close();
      ext.db.close();
    }
  });
});

describe('the global controller workspace (VM-1542)', () => {
  /** The internal project, created on first use by a message to the global controller. */
  async function internal(m: Master): Promise<Project> {
    // No node here: the session cannot start (409), the project exists after the call anyway.
    await m.call('POST', '/controller', { text: 'hello' });
    const project = m.db.repos.projects.list().find((p) => p.internal);
    expect(project).toBeDefined();
    return project!;
  }
  /** A commit on main of the internal workspace's bare repo (stands in for its template seed or its work). */
  function commit(m: Master, project: Project, message: string): string {
    const remote = m.db.repos.repos.list(project.id).find((r) => r.role === 'workspace')!.remote;
    const bare = barePath(m, remote);
    mkdirSync(bare, { recursive: true });
    sh(bare, 'init', '--quiet', '--bare');
    const work = mkdtempSync(join(tmp, 'work-'));
    sh(work, 'init', '--quiet', '-b', 'main');
    sh(work, 'commit', '--quiet', '--allow-empty', '-m', message);
    sh(work, 'push', '--quiet', '--force', bare, 'main');
    return sh(work, 'rev-parse', 'main');
  }

  it('exports the internal project and imports it into the internal project of a fresh master', async () => {
    const gc = await internal(src);
    const main = commit(src, gc, 'controller notes');
    src.db.repos.memory.create({ project_id: gc.id, kind: 'decision', title: 'Release on Fridays', source: 'owner' });
    const task = src.db.repos.tasks.create({ project_id: gc.id, title: 'Plan the reinstall' } as never);
    expect((await src.call('PUT', `/projects/${gc.slug}/prompts/controller`, { body: 'be brief\n' })).status).toBe(200);

    const res = await src.call<ProjectArchive>('GET', `/projects/${gc.slug}/export?repos=true`);
    expect(res.status).toBe(200);
    const archive = res.body;
    expect(archive.source.internal).toBe(true);
    expect(archive.git_bundles).toHaveLength(1);

    // An ordinary project's options do not apply.
    const named = await dst.call<{ error: { message: string } }>('POST', '/projects/import', { archive, name: 'X' });
    expect(named.status).toBe(400);
    expect(named.body.error.message).toMatch(/name cannot be set/);

    const dry = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, dry_run: true });
    expect(dry.status).toBe(201);
    expect(dry.body.repos).toEqual([expect.objectContaining({ role: 'workspace', action: 'internal', history: true })]);
    expect(dst.db.repos.projects.list()).toEqual([]);

    // A fresh master whose global controller was already used once: its template seed is replaced.
    const target = await internal(dst);
    const seeded = commit(dst, target, 'Seed workspace from the default template');
    expect(seeded).not.toBe(main);
    const own = dst.db.repos.tasks.create({ project_id: target.id, title: 'Already here' } as never);
    const done = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(done.status).toBe(201);
    expect(done.body.project).toMatchObject({ id: target.id, internal: true });
    expect(dst.db.repos.projects.list()).toHaveLength(1);
    const remote = dst.db.repos.repos.list(target.id).find((r) => r.role === 'workspace')!.remote;
    expect(sh(barePath(dst, remote), 'rev-parse', 'refs/heads/main')).toBe(main);
    expect(dst.db.repos.memory.list(target.id).map((m) => m.title)).toEqual(['Release on Fridays']);
    // Archived numbers continue after the task already there.
    const tasks = dst.db.repos.tasks.list(target.id);
    expect(tasks.map((t) => [t.key, t.title]).sort()).toEqual([
      [own.key, 'Already here'],
      [`${target.key_prefix}-2`, task.title],
    ]);
    expect(done.body.notes.join('\n')).toContain('task numbers continue after the 1 already here');
    const next = (await dst.call<{ key: string }>('POST', `/projects/${target.slug}/tasks`, { title: 'next' })).body;
    expect(next.key).toBe(`${target.key_prefix}-3`);
    expect((await dst.call<{ body: string }>('GET', `/projects/${target.slug}/prompts/controller`)).body.body).toBe(
      'be brief\n',
    );

    // Again: the prompt name is taken now, nothing changes.
    const twice = await dst.call<{ error: { message: string } }>('POST', '/projects/import', { archive });
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toMatch(/already has prompts controller/);
    expect(dst.db.repos.tasks.list(target.id)).toHaveLength(3);
  });
});
