// Builds (SPEC §17.47, task VM-3139) through the API: a file and an image as builds of a package, one recommended per
// channel, tasks since the previous build, installations, project isolation, and retention of files in use.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Build, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ArtifactService, LocalArtifactStore } from '../src/artifacts/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';
import { demoApk, SIGNER_SHA256, signApk } from './package-files.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
let dir: string;
let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let project: Project;
let n = 0;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-builds-'));
  db = memoryDb();
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  });
});
afterAll(async () => {
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  project = db.repos.projects.create({ slug: `shop-${++n}`, name: 'Shop' });
});

async function call<T = Build>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: object,
  token = owner,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${path}`,
    headers: { authorization: `Bearer ${token}` },
    ...(body ? { payload: body } : {}),
  });
  return { status: res.statusCode, body: res.json<T>() };
}
const record = async (body: object): Promise<Build> => {
  const r = await call('POST', '/builds', { project: project.slug, package: 'com.example.App', ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
};
const image = (tag: string) => ({ image: { ref: `registry.example.com/app:${tag}` } });
const file = (name = 'app.zip', expires = '2099-01-01T00:00:00.000Z') =>
  db.repos.artifacts.create({
    project_id: project.id,
    run_id: null,
    task_ids: [],
    kind: 'build',
    name,
    mime: 'application/zip',
    size: 7,
    sha256: 'b'.repeat(64),
    store_ref: `2026-12/${randomUUID()}`,
    created_by: 'owner',
    expires_at: expires,
  });
const get = async (b: Build) => (await call('GET', `/builds/${b.id}`)).body;

describe('builds', () => {
  it('records a file and an image, numbered per package', async () => {
    const a = file();
    const first = await record({ artifact_id: a.id, build_version: '1.4.2', commit: 'abcdef1', repo: 'app' });
    expect(first).toMatchObject({
      number: 1,
      build_version: '1.4.2',
      commit: 'abcdef1',
      artifact_id: a.id,
      file: { name: 'app.zip', size: 7, sha256: 'b'.repeat(64) },
      image: null,
      channel: 'test',
      tests: 'unknown',
      recommended: false,
    });
    const second = await record({ image: { ref: `registry.example.com/app@${DIGEST}` } });
    expect(second).toMatchObject({ number: 2, file: null, image: { digest: DIGEST } });
    expect((await record({ package: 'other', ...image('1') })).number).toBe(1);
    const page = await call<{ items: Build[] }>('GET', `/builds?project=${project.slug}&package=com.example.App`);
    expect(page.body.items.map((b) => b.number)).toEqual([2, 1]);

    const post = (body: object) => call('POST', '/builds', { project: project.slug, package: 'p', ...body });
    expect((await post({ artifact_id: a.id })).status).toBe(409);
    expect((await post({})).status).toBe(400);
    expect((await post({ artifact_id: a.id, ...image('1') })).status).toBe(400);
    const other = { ref: `registry.example.com/app@${DIGEST}`, digest: `sha256:${'c'.repeat(64)}` };
    expect((await post({ image: other })).status).toBe(400);
  });

  it('moves the recommended mark within a channel and marks older builds superseded', async () => {
    const one = await record({ ...image('1'), recommended: true });
    const stable = await record({ ...image('1s'), channel: 'stable', recommended: true });
    const two = await record(image('2'));
    const three = await record(image('3'));
    expect(await get(one)).toMatchObject({ recommended: true, superseded_by: null });
    expect((await call('PATCH', `/builds/${two.id}`, { recommended: true })).status).toBe(200);
    expect(await get(one)).toMatchObject({ recommended: false, superseded_by: { id: two.id, number: two.number } });
    expect(await get(two)).toMatchObject({ recommended: true, superseded_by: null });
    expect(await get(three)).toMatchObject({ recommended: false, superseded_by: null });
    expect((await get(stable)).recommended).toBe(true);
    // A recommended build that changes channel takes the mark there.
    await call('PATCH', `/builds/${two.id}`, { channel: 'stable' });
    expect((await get(two)).recommended).toBe(true);
    expect((await get(stable)).recommended).toBe(false);
  });

  it('lists the tasks given, else those merged since the previous build', async () => {
    const task = (title: string) => db.repos.tasks.create({ project_id: project.id, title });
    const merged = (id: string) =>
      db.repos.tasks.update(id, {
        merged: { app: { at: new Date(db.clock!()).toISOString(), sha: 'abcdef1', paths: [] } },
      } as never);
    const [early, late, open] = [task('early'), task('late'), task('open')];
    merged(early.id);
    expect((await record(image('1'))).tasks).toEqual([]);
    merged(late.id);
    expect((await record(image('2'))).tasks).toEqual([{ id: late.id, key: late.key, title: 'late' }]);
    const named = await record({ ...image('3'), tasks: [open.key, open.id] });
    expect(named.tasks.map((t) => t.key)).toEqual([open.key]);
    expect((await get(named)).tasks).toHaveLength(1);
    const unknown = { project: project.slug, package: 'p', ...image('1'), tasks: ['NOPE-1'] };
    expect((await call('POST', '/builds', unknown)).status).toBe(400);
  });

  it('records installations; the newest build on a target is the current one', async () => {
    const node = db.repos.nodes.create({ name: `node-${n}`, arch: 'arm64' } as never);
    const [one, two] = [await record(image('1')), await record(image('2'))];
    const on = (b: Build, kind: string, target: string) =>
      call('POST', `/builds/${b.id}/installs`, { kind, target, note: 'by hand' });
    expect((await on(one, 'node', node.id)).body.installs[0]).toMatchObject({ target: node.name, current: true });
    await on(one, 'server', 'web-1');
    await on(two, 'node', node.name);
    expect((await get(one)).installs.map((i) => [i.target, i.current])).toEqual([
      ['web-1', true],
      [node.name, false],
    ]);
    expect((await get(two)).installs).toMatchObject([{ kind: 'node', target: node.name, current: true }]);
    expect((await on(one, 'node', 'missing')).status).toBe(404);
    expect((await on(one, 'device', 'missing')).status).toBe(404);
  });

  it('takes a test device by id or name in any case, only one the project may use', async () => {
    const device = (name: string, allowed_projects: string[]) =>
      db.repos.testDevices.create({
        name,
        connection: { type: 'adb_wifi', host: '192.0.2.20', port: 5555 },
        credential: null,
        labels: [],
        notes: '',
        allowed_projects,
        all_projects: false,
      });
    const mine = device('Living Room TV', [project.id]);
    device('Not Mine', []);
    const b = await record(image('1'));
    const on = (target: string) => call('POST', `/builds/${b.id}/installs`, { kind: 'device', target });
    await on('living room tv');
    expect((await on(mine.id)).body.installs.map((i) => [i.target, i.current])).toEqual([
      ['Living Room TV', true],
      ['Living Room TV', false],
    ]);
    expect((await on('Not Mine')).status).toBe(404);
  });

  it("keeps a run's token to its own project", async () => {
    const b = await record(image('1'));
    const elsewhere = db.repos.projects.create({ slug: `other-${n}`, name: 'Other' });
    const run = db.repos.runs.create({
      project_id: elsewhere.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const token = tokens.create({ scope: `run:${run.id}` as never }).secret;
    expect((await call('GET', `/builds/${b.id}`, undefined, token)).status).toBe(403);
    expect((await call<{ items: Build[] }>('GET', '/builds', undefined, token)).body.items).toEqual([]);
    const mine = await call('POST', '/builds', { package: 'app', ...image('1') }, token);
    expect(mine.body).toMatchObject({ project_id: elsewhere.id, run_id: run.id });
    // Another project's file is not told apart from none.
    const a = file();
    expect((await call('POST', '/builds', { package: 'app', artifact_id: a.id }, token)).status).toBe(404);
  });

  it('retention keeps the files of recommended and installed builds; the others say the file is gone', async () => {
    const old = '2026-01-01T00:00:00.000Z';
    const make = async (name: string) => record({ package: 'kept', artifact_id: file(name, old).id });
    const [plain, best, replaced, installed] = [await make('1'), await make('2'), await make('3'), await make('4')];
    await call('PATCH', `/builds/${best.id}`, { recommended: true });
    for (const b of [replaced, installed]) {
      await call('POST', `/builds/${b.id}/installs`, { kind: 'server', target: 'web-1' });
    }
    const store = new LocalArtifactStore(join(dir, 'gc'), { maxBytes: 1000 });
    const svc = new ArtifactService({ repos: db.repos, store, now: db.clock! });
    expect(await svc.gc()).toMatchObject({ removed: 2, kept_for_builds: 2 });
    expect((await get(best)).artifact_id).toBe(best.artifact_id);
    expect((await get(installed)).artifact_id).toBe(installed.artifact_id);
    for (const b of [plain, replaced]) expect(await get(b)).toMatchObject({ artifact_id: null, file: b.file });
  });

  it('reads the facts of a file; a version not given comes from them, a damaged file is still a build', async () => {
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const upload = async (name: string, data: Buffer) => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${run.id}/artifacts?name=${name}&kind=build`,
        headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream' },
        payload: data,
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<{ id: string }>().id;
    };
    const apk = signApk(demoApk());
    const first = await record({ artifact_id: await upload('demo.apk', apk) });
    expect(first).toMatchObject({
      build_version: '1.4.2',
      facts: { format: 'apk', name: 'com.example.demo', version_code: 1042, signers: [SIGNER_SHA256] },
    });
    const given = await record({ artifact_id: await upload('demo.apk', apk), build_version: '1.4.2-rc1' });
    expect(given.build_version).toBe('1.4.2-rc1');
    const cut = await record({ artifact_id: await upload('cut.apk', apk.subarray(0, 500)) });
    expect(cut).toMatchObject({ number: 3, build_version: null, facts: null, file: { size: 500 } });
    // Two records of one file at once: one of them is refused.
    const id = await upload('twice.apk', apk);
    const both = await Promise.all(
      [1, 2].map(() => call('POST', '/builds', { project: project.slug, package: 'twice', artifact_id: id })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('removes a record without its file', async () => {
    const a = file('kept.zip');
    const b = await record({ artifact_id: a.id });
    expect((await call('DELETE', `/builds/${b.id}`)).status).toBe(200);
    expect((await call('GET', `/builds/${b.id}`)).status).toBe(404);
    expect(db.repos.artifacts.get(a.id)).toBeDefined();
  });
});
