// Project files (SPEC §17.46, task VM-3075) over a real master and real node channels: upload in pieces with a resume,
// the copies on two nodes with links and executable bits, project isolation, removal everywhere, the limits.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeAgent, ProjectFilesCache, type MasterGet } from '@vibem/node';
import { PROTOCOL_VERSION, type ProjectFiles, type ProjectFilesAdded, type RunProjectFiles } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let dir: string;
let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let url: string;
let project: string;
const agents: NodeAgent[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-project-files-'));
  db = memoryDb(Date.now());
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: join(dir, 'master') }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  });
  const port = await listenOnTestPort((p) => app.listen({ host: '127.0.0.1', port: p }));
  url = `http://127.0.0.1:${port}`;
  project = db.repos.projects.create({ slug: 'demo', name: 'Demo' }).id;
  db.repos.config.put({ project_files: { min_free_gb: 0 } } as never);
});
afterEach(async () => {
  for (const a of agents.splice(0)) a.stop();
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const base = () => `${url}/api/v1/projects/${project}/project-files`;
const call = (path: string, init: RequestInit = {}, token = owner) =>
  fetch(`${base()}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers as object) } });

async function announce(entries: object[], token = owner) {
  const res = await call('', { method: 'POST', body: JSON.stringify({ entries }), headers: { 'content-type': 'application/json' } }, token); // prettier-ignore
  return { status: res.status, body: (await res.json()) as ProjectFilesAdded & { error?: { message: string } } };
}
async function piece(upload: string, offset: number, data: Buffer) {
  const res = await call(`/uploads/${upload}?offset=${offset}`, {
    method: 'PUT',
    body: new Uint8Array(data),
    headers: { 'content-type': 'application/octet-stream' },
  });
  return { status: res.status, body: (await res.json()) as { offset?: number; done?: boolean; error?: { details?: { offset?: number }; message: string } } }; // prettier-ignore
}
async function add(path: string, data: Buffer, more: object = {}) {
  const { status, body } = await announce([{ path, size: data.length, ...more }]);
  expect(status, JSON.stringify(body)).toBe(200);
  const r = body.results[0]!;
  if (r.state === 'done') return;
  expect((await piece(r.upload_id!, r.offset, data.subarray(r.offset))).body).toMatchObject({ done: true });
}
const view = async (q = '') => (await (await call(q)).json()) as ProjectFiles;

function startRun(nodeId: string) {
  return db.repos.runs.create({
    project_id: project,
    mode: 'dev',
    node_id: nodeId,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: [],
  } as never).id;
}

/** A node: its channel to the master and its copies of project files. */
async function node(name: string, wrap: (get: MasterGet) => MasterGet = (g) => g) {
  const { id } = db.repos.nodes.create({ name, arch: 'amd64' });
  const token = tokens.create({ scope: `node:${id}` } as never).secret;
  const cache: ProjectFilesCache = new ProjectFilesCache({
    root: join(dir, name),
    get: wrap((path, opts) => agent.masterGet(path, opts)),
    report: (copies, full) => agent.reportProjectFiles(copies, full),
    retryMs: () => 5,
  });
  const agent: NodeAgent = new NodeAgent({
    master: url,
    token,
    hello: () => ({ active_runs: [], proto: PROTOCOL_VERSION, vibem_version: '0.5.0', arch: 'amd64' }) as never,
    heartbeat: () => ({}) as never,
    projectFiles: cache,
    initialBackoffMs: 10,
  });
  agents.push(agent);
  agent.start();
  await vi.waitFor(() => expect(agent.state).toBe('connected'));
  return { id, token, cache, agent, root: join(dir, name, project) };
}
const spec = async (): Promise<RunProjectFiles> => {
  const v = await view();
  return { rev: v.rev!, files: v.files, bytes: v.bytes, min_free_bytes: 0 };
};

it('files added once reach two nodes whole, with links and executable bits, and go everywhere when removed', async () => {
  const big = randomBytes(3 * 1024 * 1024);
  const added = await announce([
    { path: 'game/data.pak', size: big.length, sha256: sha(big) },
    { path: 'game/empty', type: 'dir' },
    { path: 'game/current', type: 'symlink', target: 'data.pak' },
  ]);
  expect(added.body.results.map((r) => r.state)).toEqual(['upload', 'done', 'done']);
  // Interrupted after the first megabyte: announcing the file again tells where to go on.
  const id = added.body.results[0]!.upload_id!;
  expect((await piece(id, 0, big.subarray(0, 1 << 20))).body).toEqual({ offset: 1 << 20, done: false });
  const again = await announce([{ path: 'game/data.pak', size: big.length, sha256: sha(big) }]);
  expect(again.body.results[0]).toEqual({ path: 'game/data.pak', state: 'upload', upload_id: id, offset: 1 << 20 });
  expect((await piece(id, 5, big)).body.error?.details?.offset).toBe(1 << 20);
  expect((await piece(id, 1 << 20, big.subarray(1 << 20))).body).toEqual({ offset: big.length, done: true });
  await add('game/run.sh', Buffer.from('#!/bin/sh\necho hi\n'));
  await add('same.bin', big, { sha256: sha(big) });

  const v = await view('?dir=game');
  expect(v.items.map((i) => [i.name, i.type, i.executable])).toEqual([
    ['empty', 'dir', false],
    ['current', 'symlink', false],
    ['data.pak', 'file', false],
    ['run.sh', 'file', true],
  ]);
  // Equal content is kept once.
  expect(v.stored_bytes).toBe(big.length + 18);

  const want = await spec();
  // The first node loses its connection in the middle of the big file.
  const froms: (number | undefined)[] = [];
  let cut = false;
  const one = await node('one', (get) => async (path, opts) => {
    const res = await get(path, opts);
    if (!path.endsWith(sha(big))) return res;
    froms.push(opts.from);
    if (cut) return res;
    cut = true;
    return {
      ...res,
      body: (async function* () {
        let n = 0;
        for await (const c of res.body) {
          if ((n += c.length) > 1 << 20) throw new Error('connection reset');
          yield c;
        }
      })(),
    };
  });
  const two = await node('two');
  for (const n of [one, two]) {
    const ready = (await n.cache.ensure(project, want, startRun(n.id)))!;
    expect(ready.rev).toBe(want.rev);
    expect(sha(await readFile(join(ready.dir, 'game/data.pak')))).toBe(sha(big));
    expect(await readlink(join(ready.dir, 'game/current'))).toBe('data.pak');
    expect((await stat(join(ready.dir, 'game/run.sh'))).mode & 0o777).toBe(0o555);
    expect((await stat(join(ready.dir, 'game/data.pak'))).mode & 0o777).toBe(0o444);
    expect(await readdir(join(ready.dir, 'game/empty'))).toEqual([]);
    expect((await lstat(join(ready.dir, 'same.bin'))).ino).toBe((await lstat(join(ready.dir, 'game/data.pak'))).ino);
  }
  expect(froms).toHaveLength(2);
  expect(froms[1]).toBeGreaterThan(0);
  await vi.waitFor(async () =>
    expect((await view()).copies.map((c) => [c.node_name, c.state, c.current, c.bytes])).toEqual([
      ['one', 'ready', true, want.bytes - big.length],
      ['two', 'ready', true, want.bytes - big.length],
    ]),
  );

  // Removed: the master at once, a node without a run too, a node whose run still reads the files when that ends.
  const runs = db.repos.runs.list({ node_id: one.id });
  await two.cache.release(project, db.repos.runs.list({ node_id: two.id })[0]!.id);
  const removed = await call('?path=game', { method: 'DELETE' });
  expect(await removed.json()).toEqual({ removed: 4, freed_bytes: 18 });
  await call('?path=same.bin', { method: 'DELETE' });
  await vi.waitFor(() => expect(existsSync(two.root)).toBe(false), { timeout: 10_000 });
  expect(sha(await readFile(join(one.root, 'trees', want.rev, 'same.bin')))).toBe(sha(big));
  await one.cache.release(project, runs[0]!.id);
  expect(existsSync(one.root)).toBe(false);
  await vi.waitFor(async () => expect((await view()).copies).toEqual([]));
  const blobs = await readdir(join(dir, 'master/project_files', project, 'blobs'), { recursive: true, withFileTypes: true }); // prettier-ignore
  expect(blobs.filter((e) => e.isFile())).toEqual([]);
});

it('a changed version reuses what stayed, and a node that was away drops the rest when it is back', async () => {
  const [a, b, c] = [randomBytes(5000), randomBytes(6000), randomBytes(7000)] as const;
  await add('a', a);
  await add('b', b);
  const n = await node('one');
  const run = startRun(n.id);
  await n.cache.ensure(project, await spec(), run);
  await n.cache.release(project, run);
  await vi.waitFor(async () => expect((await view()).copies[0]?.state).toBe('ready'));
  n.agent.stop();
  await add('b', c);
  await call('?path=a', { method: 'DELETE' });
  await add('a2', a);
  const back = new NodeAgent({
    master: url,
    token: n.token,
    hello: () => ({ active_runs: [], proto: PROTOCOL_VERSION, vibem_version: '0.5.0', arch: 'amd64' }) as never,
    heartbeat: () => ({}) as never,
    projectFiles: n.cache,
  });
  agents.push(back);
  back.start();
  (n.agent as { masterGet: unknown }).masterGet = back.masterGet.bind(back);
  (n.agent as { reportProjectFiles: unknown }).reportProjectFiles = back.reportProjectFiles.bind(back);
  await vi.waitFor(async () => expect(await readdir(join(n.root, 'blobs'))).toEqual([sha(a)]), { timeout: 10_000 });
  await vi.waitFor(async () => expect((await view()).copies[0]).toMatchObject({ state: 'partial', bytes: 5000 }));
  const ready = await n.cache.ensure(project, await spec(), startRun(n.id));
  expect(ready).toMatchObject({ files: 2, fetched: 7000 });
});

it('a file named by its source goes on where it stopped, and is not sent again when it is there', async () => {
  const data = randomBytes(1 << 20);
  const e = { path: 'web/a.bin', size: data.length, source: '1:2:a.bin' };
  const id = (await announce([e])).body.results[0]!.upload_id!;
  await piece(id, 0, data.subarray(0, 1000));
  expect((await announce([e])).body.results[0]).toMatchObject({ state: 'upload', upload_id: id, offset: 1000 });
  expect((await piece(id, 1000, data.subarray(1000))).body).toMatchObject({ done: true });
  const { rev } = await view();
  expect((await announce([e])).body.results[0]).toMatchObject({ state: 'done' });
  expect((await view()).rev).toBe(rev);
  // Changed since (another time stamp): sent anew.
  expect((await announce([{ ...e, source: '1:3:a.bin' }])).body.results[0]).toMatchObject({
    state: 'upload',
    offset: 0,
  });
});

it('only the project, and nodes with a run or a copy of it, read the files; runs do not change them', async () => {
  const data = randomBytes(2000);
  await add('a', data, { sha256: sha(data) });
  const n = await node('one');
  expect((await call('/manifest', {}, n.token)).status).toBe(404);
  expect((await call(`/content/${sha(data)}`, {}, n.token)).status).toBe(404);
  // Claiming a copy gives no right to one.
  n.agent.reportProjectFiles(
    [{ project_id: project, state: 'ready', rev: null, bytes: 1, bytes_done: 1, bytes_total: 1, error: null }],
    false,
  );
  await new Promise((r) => setImmediate(r));
  expect((await call('/manifest', {}, n.token)).status).toBe(404);
  const run = startRun(n.id);
  const part = await call(`/content/${sha(data)}`, { headers: { range: 'bytes=1500-' } }, n.token);
  expect([part.status, part.headers.get('content-range')]).toEqual([206, 'bytes 1500-1999/2000']);
  expect(Buffer.from(await part.arrayBuffer()).equals(data.subarray(1500))).toBe(true);

  const other = db.repos.projects.create({ slug: 'other', name: 'Other' }).id;
  const mine = tokens.create({ scope: `run:${run}` } as never).secret;
  const foreign = tokens.create({ scope: `controller:${other}` } as never).secret;
  expect((await call('', {}, mine)).status).toBe(200);
  expect((await call('', {}, foreign)).status).toBeGreaterThanOrEqual(403);
  expect((await announce([{ path: 'b', size: 1 }], mine)).status).toBe(403);
  expect((await call('?path=a', { method: 'DELETE' }, mine)).status).toBe(403);
  // The owner may let runs publish.
  db.repos.projects.update(project, { config_overrides: { permissions: { dev: { project_files: { write: 'allow' } } } } } as never); // prettier-ignore
  expect((await announce([{ path: 'b', size: 1 }], mine)).status).toBe(200);
});

it('refuses what does not fit, before a byte is sent, and paths that lead out or through a link', async () => {
  db.repos.config.put({ project_files: { min_free_gb: 0, max_gb: 0.001 } } as never);
  const over = await announce([{ path: 'big', size: 5_000_000 }]);
  expect([over.status, over.body.error?.message]).toEqual([
    413,
    "the project's files would take 4.8 MB, more than the 1.0 MB allowed (setting project_files.max_gb)",
  ]);
  db.repos.config.put({ project_files: { min_free_gb: 10_000 } } as never);
  const full = await announce([{ path: 'big', size: 5_000_000 }]);
  expect(full.status).toBe(413);
  expect(full.body.error?.message).toMatch(/^not enough disk space on the master: 4\.8 MB needed, 0 B free above/);
  db.repos.config.put({ project_files: { min_free_gb: 0 } } as never);

  expect((await announce([{ path: '../x', size: 1 }])).status).toBe(400);
  expect((await announce([{ path: 'l', type: 'symlink', target: '../../etc' }])).status).toBe(400);
  await announce([{ path: 'd', type: 'dir' }, { path: 'l', type: 'symlink', target: 'd' }]); // prettier-ignore
  expect((await announce([{ path: 'l/x', size: 1 }])).status).toBe(409);
  const wrong = await announce([{ path: 'w', size: 3, sha256: sha(Buffer.from('abc')) }]);
  expect((await piece(wrong.body.results[0]!.upload_id!, 0, Buffer.from('abd'))).body.error?.message).toMatch(
    /damaged/,
  );
});

it('a node without room refuses the run with the sizes, and a stopped run leaves a transfer to go on with', async () => {
  const data = randomBytes(4 * 1024 * 1024);
  await add('big', data);
  const stop = new AbortController();
  const n = await node('one', (get) => async (path, opts) => {
    const res = await get(path, opts);
    if (stop.signal.aborted || !path.includes('/content/')) return res;
    return {
      ...res,
      body: (async function* () {
        for await (const c of res.body) {
          yield c;
          stop.abort(new Error('stopped'));
        }
      })(),
    };
  });
  await expect(n.cache.ensure(project, { ...(await spec()), min_free_bytes: 1e18 }, startRun(n.id))).rejects.toThrow(
    /do not fit on this node: 4\.0 MB to fetch, 0 B free above/,
  );
  const run = startRun(n.id);
  await expect(n.cache.ensure(project, await spec(), run, stop.signal)).rejects.toThrow('stopped');
  await n.cache.release(project, run);
  const ready = await n.cache.ensure(project, await spec(), startRun(n.id));
  expect(ready!.fetched).toBeLessThan(data.length);
  expect(sha(await readFile(join(ready!.dir, 'big')))).toBe(sha(data));
  // A damaged copy of an unfinished download is noticed.
  await add('next', randomBytes(100));
  const { rev } = await spec();
  const next = (await (await call('/manifest')).json()) as { entries: { path: string; sha256: string }[] };
  await writeFile(join(n.root, 'parts', next.entries.find((e) => e.path === 'next')!.sha256), 'wrong start');
  expect((await n.cache.ensure(project, await spec(), startRun(n.id)))?.rev).toBe(rev);
});
