// Global search (task 28): typed full-text results over tasks, inbox items and memory, best first, scoped to the
// caller's project for project controllers; a task key finds that task first.
import type { Project, SearchResult, Task } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let ctl: string;
let music: Project;
let other: Project;

beforeEach(async () => {
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  music = mdb.repos.projects.create({ slug: 'sync-music', name: 'Sync Music' });
  other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  ctl = tokens.create({ scope: `controller:${music.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = SearchResult>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, bearer = owner) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const search = async (qs: string, bearer = owner) => (await call('GET', `/search?${qs}`, undefined, bearer)).body.items;

async function seed(): Promise<Task> {
  const t = (
    await call<Task>('POST', '/projects/sync-music/tasks', {
      title: 'Conflict resolution for playlists',
      description: 'Two devices edit the same playlist.',
      labels: ['sync'],
    })
  ).body;
  await call('POST', '/projects/sync-music/tasks', { title: 'Unrelated', description: 'mentions conflict once' });
  await call('POST', '/projects/other/tasks', { title: 'Conflict in other project' });
  await call('POST', '/inbox', {
    type: 'question',
    title: 'Which conflict policy?',
    project_id: music.id,
    options: [
      { key: 'a', label: 'Last write wins' },
      { key: 'b', label: 'Ask' },
    ],
  });
  await call('POST', '/projects/sync-music/memory', { kind: 'decision', title: 'Conflict policy: last write wins' });
  return t;
}

describe('GET /search', () => {
  it('returns mixed typed results, best match first, with snippets', async () => {
    const t = await seed();
    const items = await search('q=conflict');
    expect(new Set(items.map((i) => i.type))).toEqual(new Set(['task', 'inbox', 'memory']));
    expect(items).toHaveLength(5);
    expect(items.map((i) => i.rank)).toEqual([...items.map((i) => i.rank)].sort((a, b) => a - b));
    // Title matches outrank a body mention.
    const titles = items.map((i) => i.title);
    expect(titles.indexOf('Unrelated')).toBe(titles.length - 1);
    const task = items.find((i) => i.id === t.id);
    expect(task).toMatchObject({ type: 'task', key: t.key, project_id: music.id, status: 'ready' });
    expect(task?.snippet).toContain('**Conflict**');
    expect(items.find((i) => i.type === 'memory')?.status).toBe('decision');
    expect(items.find((i) => i.type === 'inbox')?.status).toBe('open');
  });

  it('filters by types, project and limit; inbox options and labels are searchable', async () => {
    await seed();
    expect((await search('q=conflict&types=memory')).map((i) => i.type)).toEqual(['memory']);
    expect(new Set((await search('q=conflict&types=task,inbox')).map((i) => i.type))).toEqual(
      new Set(['task', 'inbox']),
    );
    expect((await search('q=conflict&project=other')).map((i) => i.title)).toEqual(['Conflict in other project']);
    expect(await search('q=conflict&limit=2')).toHaveLength(2);
    // Date filter (task 385): nothing changed in the future, everything since 2000.
    expect(await search('q=conflict&since=2999-01-01T00:00:00.000Z')).toEqual([]);
    expect((await search('q=conflict&since=2000-01-01T00:00:00.000Z')).length).toBeGreaterThan(2);
    expect((await search('q=write%20wins')).map((i) => i.type).sort()).toEqual(['inbox', 'memory']);
    expect((await search('q=sync&types=task')).map((i) => i.title)).toEqual(['Conflict resolution for playlists']);
    expect((await call('GET', '/search?q=x&types=transcript')).status).toBe(400);
    expect((await call('GET', '/search?q=')).status).toBe(400);
    expect((await call('GET', '/search?q=x&project=nope')).status).toBe(404);
    expect(await search(`q=${encodeURIComponent('"* OR NEAR(')}`)).toEqual([]);
  });

  it('a project controller sees only its project; runs cannot search', async () => {
    await seed();
    const items = await search('q=conflict', ctl);
    expect(items.every((i) => i.project_id === music.id)).toBe(true);
    expect(items.some((i) => i.title === 'Conflict in other project')).toBe(false);
    expect((await call('GET', '/search?q=conflict&project=other', undefined, ctl)).status).toBe(403);
    const run = mdb.repos.runs.create({
      project_id: music.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    const dev = tokens.create({ scope: `run:${run.id}` }).secret;
    expect((await call('GET', '/search?q=conflict', undefined, dev)).status).toBe(403);
    expect(other.slug).toBe('other');
  });

  it('a task key finds the task first; edits and deletes keep the index in sync', async () => {
    const t = await seed();
    const byKey = await search(`q=${t.key.toLowerCase()}`);
    expect(byKey[0]).toMatchObject({ id: t.id, key: t.key });
    await call('PATCH', `/tasks/${t.key}`, { title: 'Merge strategy for playlists' });
    expect((await search('q=merge&types=task')).map((i) => i.id)).toEqual([t.id]);
    expect((await search('q=conflict&types=task')).some((i) => i.id === t.id)).toBe(false);
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/tasks/${t.key}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(await search('q=merge&types=task')).toEqual([]);
  });
});
