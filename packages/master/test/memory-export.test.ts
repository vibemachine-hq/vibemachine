// Memory export (task 192, SPEC §4.10): docs/vibemachine/{state,decisions,changelog}.md committed into the workspace
// repo through the git provider; unchanged exports commit nothing; without a provider remote → 409.
import type { Memory, MemoryExportResult, Project, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider, GitProviderError, NoGitProvider, type GitProvider } from '../src/git/index.js';
import { renderMemoryExport } from '../src/memory/export.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let git: FakeGitProvider;

async function start(provider: GitProvider): Promise<void> {
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: provider,
  });
}
beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  git = new FakeGitProvider();
  await start(git);
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: object,
  bearer = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

describe('memory export', () => {
  it('commits state, decisions and changelog into the workspace repo; a second export commits nothing', async () => {
    const project = (await call<Project>('POST', '/projects', { name: 'Sync Music' })).body;
    const t = (await call<Task>('POST', '/projects/sync-music/tasks', { title: 'engine' })).body;
    const d1 = (
      await call<Memory>('POST', '/projects/sync-music/memory', {
        kind: 'decision',
        title: 'Use REST',
        body: 'Why: simple.',
        tags: ['api'],
      })
    ).body;
    await call('POST', '/projects/sync-music/memory', { kind: 'decision', title: 'Use gRPC', supersedes: d1.id });
    await call('POST', '/projects/sync-music/memory', {
      kind: 'run_summary',
      title: 'Run 1: engine skeleton',
      body: 'Added the sync engine.',
      task_ids: [t.key],
    });
    await call('PUT', '/projects/sync-music/state', { body: 'M1 in progress' });

    const res = await call<MemoryExportResult>('POST', '/projects/sync-music/memory/export');
    expect(res.status).toBe(200);
    expect(res.body.files).toEqual([
      'docs/vibemachine/state.md',
      'docs/vibemachine/decisions.md',
      'docs/vibemachine/changelog.md',
    ]);
    expect(res.body.commit).toMatch(/^fake/);
    const files = git.files.get('sync-music-workspace')!;
    expect(files.get('docs/vibemachine/state.md')).toContain('M1 in progress');
    const decisions = files.get('docs/vibemachine/decisions.md')!;
    expect(decisions).toContain('## ADR-001: Use REST');
    expect(decisions).toContain('**superseded by ADR-002**');
    expect(decisions).toContain('## ADR-002: Use gRPC');
    expect(files.get('docs/vibemachine/changelog.md')).toContain(`_tasks: ${t.key}_`);
    expect(git.commits.get('sync-music-workspace')?.at(-1)?.changed).toHaveLength(3);

    const again = await call<MemoryExportResult>('POST', '/projects/sync-music/memory/export');
    expect(again.body.commit).toBeNull();
    await call('PUT', '/projects/sync-music/state', { body: 'M2 started' });
    const third = await call<MemoryExportResult>('POST', '/projects/sync-music/memory/export');
    expect(third.body.commit).not.toBeNull();
    expect(git.commits.get('sync-music-workspace')?.at(-1)?.changed).toEqual(['docs/vibemachine/state.md']);
    const events = mdb.repos.events.list({ type: 'memory.exported' } as never);
    expect(events).toHaveLength(3);
    expect(project.slug).toBe('sync-music');
  });

  it('runs cannot export; without a provider remote it is 409; a provider failure is 503', async () => {
    await call('POST', '/projects', { name: 'Sync Music' });
    const p = mdb.repos.projects.resolve('sync-music')!;
    const run = mdb.repos.runs.create({
      project_id: p.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const dev = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('POST', '/projects/sync-music/memory/export', undefined, dev)).status).toBe(403);
    git.failWith = new GitProviderError('unavailable', 'down');
    expect((await call('POST', '/projects/sync-music/memory/export')).status).toBe(409);
    git.failWith = undefined;
    const original = git.commitFiles.bind(git);
    git.commitFiles = () => Promise.reject(new GitProviderError('unavailable', 'down'));
    expect((await call('POST', '/projects/sync-music/memory/export')).status).toBe(503);
    git.commitFiles = original;

    await app.close();
    await start(new NoGitProvider());
    await call('POST', '/projects', { name: 'Local' });
    const local = await call<{ error: { message: string } }>('POST', '/projects/local/memory/export');
    expect(local.status).toBe(409);
    expect(local.body.error.message).toMatch(/workspace repo with a remote/);
  });

  // Bug 199 (testing session 2026-11-25 #10): a provider outage during the workspace lookup (getRepo) is swallowed
  // and answered 409 "is not a repo of the git provider"; API.md promises 503 when the provider fails.
  it.fails('a provider outage while looking up the workspace repo is 503, not 409 (task 199)', async () => {
    await call('POST', '/projects', { name: 'Sync Music' });
    git.failWith = new GitProviderError('unavailable', 'down');
    const res = await call<{ error: { message: string } }>('POST', '/projects/sync-music/memory/export');
    git.failWith = undefined;
    expect(res.status).toBe(503);
  });

  it('renders empty sections', () => {
    const project = { name: 'Empty' } as Project;
    const files = renderMemoryExport(project, [], new Map());
    expect(files.map((f) => f.content.split('\n')[1])).toEqual([
      '# Project state — Empty',
      '# Decisions — Empty',
      '# Changelog — Empty',
    ]);
    expect(files[0]?.content).toContain('No project state recorded yet');
  });
});
