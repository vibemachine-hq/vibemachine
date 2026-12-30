// The gallery (task VM-3126): media of tasks, runs and chats with their source, filters, paging in the database,
// project isolation, and byte ranges of artifact content.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GalleryItem } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let dir: string;
let ids: Record<'demo' | 'other' | 'login' | 'test' | 'chat', string>;
let loginKey: string;

const day = (n: number) => `2026-12-${String(n).padStart(2, '0')}T10:00:00.000Z`;

function add(project: string, name: string, mime: string, at: string, link: { run?: string; tasks?: string[] } = {}) {
  const a = db.repos.artifacts.create({
    project_id: project,
    run_id: link.run ?? null,
    task_ids: link.tasks ?? [],
    kind: 'other',
    name,
    mime,
    size: 10,
    sha256: 'x',
    store_ref: name,
    created_by: 'owner',
    expires_at: day(31),
  });
  db.sqlite.prepare('UPDATE artifacts SET created_at = ? WHERE id = ?').run(at, a.id);
  return a.id;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-gallery-'));
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  });
  const demo = db.repos.projects.create({ slug: 'demo', name: 'Demo' }).id;
  const other = db.repos.projects.create({ slug: 'other', name: 'Other' }).id;
  const login = db.repos.tasks.create({ project_id: demo, title: 'Login page' } as never);
  const run = (mode: string) =>
    db.repos.runs.create({
      project_id: demo,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [],
    } as never).id;
  ids = { demo, other, login: login.id, test: run('test'), chat: run('chat') };
  loginKey = login.key;
  add(demo, 'cover.png', 'image/png', day(1), { tasks: [login.id] });
  add(demo, 'login-1280.png', 'image/png', day(2), { run: ids.test, tasks: [login.id] });
  add(demo, 'Екран-входу.png', 'image/png', day(3), { run: ids.chat });
  add(demo, 'demo.mp4', 'video/mp4', day(4), { run: ids.test });
  add(demo, 'jingle.mp3', 'application/octet-stream', day(5), { run: ids.test });
  add(demo, 'report.pdf', 'application/pdf', day(6), { run: ids.test });
  add(demo, 'run.log', 'text/plain', day(7), { run: ids.test });
  add(demo, 'fake.png', 'text/plain', day(7), { run: ids.test });
  add(other, 'other.png', 'image/png', day(8));
});
afterAll(async () => {
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}, token = owner) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}`, ...headers } });
type Page = { items: GalleryItem[]; next_cursor: string | null };
const page = async (query: string, token = owner) => (await get(`/gallery?${query}`, {}, token)).json() as Page;
const names = async (query: string, token = owner) => (await page(query, token)).items.map((a) => a.name);

describe('gallery (task VM-3126)', () => {
  it('lists the media of a project, newest first, with type and source; other files stay out', async () => {
    const { items } = await page('project=demo');
    expect(items.map((a) => [a.name, a.media, a.source])).toEqual([
      ['report.pdf', 'pdf', 'run'],
      ['jingle.mp3', 'audio', 'run'],
      ['demo.mp4', 'video', 'run'],
      ['Екран-входу.png', 'image', 'chat'],
      ['login-1280.png', 'image', 'run'],
      ['cover.png', 'image', 'task'],
    ]);
    expect(items[4]).toMatchObject({
      project: { slug: 'demo', name: 'Demo', internal: false },
      run: { id: ids.test, mode: 'test', chat_id: null },
      tasks: [{ id: ids.login, key: loginKey, title: 'Login page' }],
    });
    expect(items[4]).not.toHaveProperty('store_ref');
    expect(items[5]!.run).toBeNull();
  });

  it('filters by type, source, task, run, name and time', async () => {
    expect(await names('project=demo&media=video,audio')).toEqual(['jingle.mp3', 'demo.mp4']);
    expect(await names('project=demo&source=chat')).toEqual(['Екран-входу.png']);
    expect(await names('project=demo&source=task,chat')).toEqual(['Екран-входу.png', 'cover.png']);
    expect(await names(`project=demo&task=${loginKey}`)).toEqual(['login-1280.png', 'cover.png']);
    expect(await names('project=demo&task=DEMO-999')).toEqual([]);
    expect(await names(`project=demo&run=${ids.chat.slice(-8).toLowerCase()}`)).toEqual(['Екран-входу.png']);
    expect(await names('project=demo&name=LOGIN')).toEqual(['login-1280.png']);
    expect(await names(`project=demo&name=${encodeURIComponent('екран')}`)).toEqual(['Екран-входу.png']);
    expect(await names('project=demo&name=%25')).toEqual([]);
    expect(await names(`project=demo&since=${day(2)}&until=${day(4)}`)).toEqual(['Екран-входу.png', 'login-1280.png']);
    expect((await get('/gallery?media=text')).statusCode).toBe(400);
    expect((await get('/gallery?project=nope')).statusCode).toBe(404);
  });

  it('shows every project without one, but none in the trash; a confined token sees its own', async () => {
    expect((await names(''))[0]).toBe('other.png');
    const ctl = tokens.create({ scope: `controller:${ids.demo}` }).secret;
    expect(await names('', ctl)).toHaveLength(6);
    db.sqlite.prepare("UPDATE projects SET status = 'deleted' WHERE id = ?").run(ids.other);
    expect(await names('')).not.toContain('other.png');
    db.sqlite.prepare("UPDATE projects SET status = 'active' WHERE id = ?").run(ids.other);
  });

  it('pages through 1000 pictures without gaps or repeats, also with equal times', async () => {
    const big = db.repos.projects.create({ slug: 'big', name: 'Big' }).id;
    db.sqlite.transaction(() => {
      for (let i = 0; i < 1000; i++) add(big, `shot-${i}.png`, 'image/png', day(1 + (i % 3)));
    })();
    const seen: string[] = [];
    let cursor: string | null = '';
    let pages = 0;
    while (cursor !== null) {
      const p: Page = await page(`project=big&limit=60${cursor ? `&cursor=${cursor}` : ''}`);
      expect(p.items.length).toBeLessThanOrEqual(60);
      seen.push(...p.items.map((a) => a.id));
      cursor = p.next_cursor;
      pages++;
    }
    expect(pages).toBe(17);
    expect(new Set(seen).size).toBe(1000);
  });
});

describe('byte ranges of artifact content (task VM-3126)', () => {
  it('serves the part a player asks for, the whole without or with a stale range, 416 outside', async () => {
    const up = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${ids.test}/artifacts?name=clip.mp4&kind=other`,
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'video/mp4' },
      payload: Buffer.from('0123456789'),
    });
    const { id, sha256 } = up.json() as { id: string; sha256: string };
    const read = (headers: Record<string, string>) => get(`/artifacts/${id}/content`, headers);
    const part = await read({ range: 'bytes=2-5' });
    expect([part.statusCode, part.body]).toEqual([206, '2345']);
    expect(part.headers).toMatchObject({ 'content-range': 'bytes 2-5/10', 'content-length': '4' });
    expect((await read({ range: 'bytes=-3' })).body).toBe('789');
    expect((await read({ range: 'bytes=0-' })).statusCode).toBe(206);
    expect((await read({ range: 'bytes=2-5', 'if-range': `"${sha256}"` })).statusCode).toBe(206);
    const stale = await read({ range: 'bytes=2-5', 'if-range': '"old"' });
    expect([stale.statusCode, stale.body]).toEqual([200, '0123456789']);
    expect((await read({ range: 'bytes=10-' })).statusCode).toBe(416);
    const whole = await read({});
    expect([whole.statusCode, whole.body, whole.headers['accept-ranges']]).toEqual([200, '0123456789', 'bytes']);
  });
});
