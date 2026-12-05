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
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}

const tmp = mkdtempSync(join(tmpdir(), 'vibem-history-it-'));
let n = 0;

async function master(maxBytes?: number): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const git = new FakeGitProvider();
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

process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
