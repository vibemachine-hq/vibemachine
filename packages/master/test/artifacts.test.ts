// Artifacts (task 155): upload of run outputs (raw body, sha256, caps), list/show/content with project isolation,
// safe content headers, node and run token rules, and retention that keeps artifacts of open tasks.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Artifact } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ArtifactService, LocalArtifactStore } from '../src/artifacts/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-artifacts-'));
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
afterEach(async () => {
  await app.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function fixture() {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const other = db.repos.projects.create({ slug: 'other', name: 'Other' });
  const task = db.repos.tasks.create({ project_id: project.id, title: 'Login page' } as never);
  const extra = db.repos.tasks.create({ project_id: project.id, title: 'Docs' } as never);
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'test',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: [task.id],
  } as never);
  return { node, project, other, task, extra, run };
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), randomBytes(2000)]);

async function upload(runId: string, query: string, body: Buffer, mime: string, token = owner) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/runs/${runId}/artifacts?${query}`,
    headers: { authorization: `Bearer ${token}`, 'content-type': mime },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as Artifact & { error?: { message: string } } };
}

const get = (url: string, token = owner) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` } });

describe('artifacts (task 155)', () => {
  it('uploads a screenshot and a JUnit report, lists them with sha256, serves the content', async () => {
    const t = fixture();
    const shot = await upload(t.run.id, 'name=login.png&kind=screenshot', PNG, 'image/png');
    expect(shot.status).toBe(201);
    expect(shot.body).toMatchObject({
      project_id: t.project.id,
      run_id: t.run.id,
      task_ids: [t.task.id],
      kind: 'screenshot',
      name: 'login.png',
      mime: 'image/png',
      size: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      created_by: 'owner',
    });
    expect(shot.body).not.toHaveProperty('store_ref');
    const junit = Buffer.from('<testsuite tests="2" failures="0"></testsuite>\n');
    const report = await upload(
      t.run.id,
      `name=junit.xml&kind=test_report&task=${t.extra.key}`,
      junit,
      'application/xml',
    );
    expect(report.status).toBe(201);
    expect(report.body.task_ids).toEqual([t.task.id, t.extra.id]);
    // A JSON artifact is stored as bytes, not parsed.
    const json = await upload(
      t.run.id,
      'name=coverage.json&kind=coverage',
      Buffer.from('{"lines":91.5}'),
      'application/json',
    );
    expect(json.body.size).toBe(14);

    const list = (await get(`/artifacts?run=${t.run.id}`)).json() as { items: Artifact[] };
    expect(list.items.map((a) => a.name)).toEqual(['coverage.json', 'junit.xml', 'login.png']);
    const byTask = (await get(`/artifacts?task=${t.extra.key}`)).json() as { items: Artifact[] };
    expect(byTask.items.map((a) => a.name)).toEqual(['junit.xml']);
    const kinds = (await get('/artifacts?filter[kind]=screenshot')).json() as { items: Artifact[] };
    expect(kinds.items).toHaveLength(1);

    const content = await get(`/artifacts/${shot.body.id}/content`);
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload.equals(PNG)).toBe(true);
    expect(content.headers['content-type']).toBe('image/png');
    expect(content.headers['x-content-type-options']).toBe('nosniff');
    expect(content.headers['content-security-policy']).toMatch(/^sandbox/);
    expect(content.headers['content-disposition']).toBe('inline; filename="login.png"');
    // XML (could carry script in a browser) is an attachment.
    const xml = await get(`/artifacts/${report.body.id}/content`);
    expect(xml.headers['content-disposition']).toBe('attachment; filename="junit.xml"');
    expect(xml.body).toBe(junit.toString());
    // Files on disk are 0600 under the data dir, no partial files left.
    const months = await readdir(join(dir, 'artifacts'));
    expect((await readdir(join(dir, 'artifacts', months[0]!))).every((f) => !f.endsWith('.part'))).toBe(true);

    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/v1/artifacts/${json.body.id}`,
          headers: { authorization: `Bearer ${owner}` },
        })
      ).statusCode,
    ).toBe(200);
    expect((await get(`/artifacts/${json.body.id}`)).statusCode).toBe(404);
  });

  it('validates names, mime types and tasks', async () => {
    const t = fixture();
    expect((await upload(t.run.id, 'name=../etc/passwd', PNG, 'image/png')).status).toBe(400);
    expect((await upload(t.run.id, 'name=a.png&kind=movie', PNG, 'image/png')).status).toBe(400);
    expect((await upload(t.run.id, 'name=a.png', PNG, 'not a mime')).status).toBe(415); // Fastify refuses a malformed Content-Type;
    const otherTask = db.repos.tasks.create({ project_id: t.other.id, title: 'x' } as never);
    expect((await upload(t.run.id, `name=a.png&task=${otherTask.id}`, PNG, 'image/png')).status).toBe(400);
    expect((await upload('01J00000000000000000000000', 'name=a.png', PNG, 'image/png')).status).toBe(404);
  });

  it('run tokens upload only for their run, nodes only for runs placed on them, controllers only their project', async () => {
    const t = fixture();
    const second = db.repos.runs.create({
      project_id: t.project.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const runToken = tokens.create({ scope: `run:${t.run.id}` }).secret;
    const mine = await upload(t.run.id, 'name=a.png', PNG, 'image/png', runToken);
    expect(mine.status).toBe(201);
    expect(mine.body.created_by).toBe(`run:${t.run.id}`);
    expect((await upload(second.id, 'name=b.png', PNG, 'image/png', runToken)).status).toBe(403);

    const nodeToken = tokens.create({ scope: `node:${t.node.id}` }).secret;
    expect((await upload(t.run.id, 'name=c.png', PNG, 'image/png', nodeToken)).status).toBe(201);
    expect((await upload(second.id, 'name=d.png', PNG, 'image/png', nodeToken)).status).toBe(404);
    // Nodes cannot read artifacts back.
    expect((await get(`/artifacts/${mine.body.id}`, nodeToken)).statusCode).toBe(403);

    const otherCtl = tokens.create({ scope: `controller:${t.other.id}` }).secret;
    expect((await upload(t.run.id, 'name=e.png', PNG, 'image/png', otherCtl)).status).toBe(403);
    expect((await get(`/artifacts/${mine.body.id}`, otherCtl)).statusCode).toBe(403);
    expect((await get(`/artifacts/${mine.body.id}/content`, otherCtl)).statusCode).toBe(403);
    expect(((await get('/artifacts', otherCtl)).json() as { items: Artifact[] }).items).toEqual([]);
    const ownCtl = tokens.create({ scope: `controller:${t.project.id}` }).secret;
    expect(((await get('/artifacts', ownCtl)).json() as { items: Artifact[] }).items).toHaveLength(2);
    // Only the owner deletes.
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/artifacts/${mine.body.id}`,
      headers: { authorization: `Bearer ${ownCtl}` },
    });
    expect(del.statusCode).toBe(403);
  });

  it('enforces the per-object and per-run size caps without keeping partial files', async () => {
    const t = fixture();
    const root = join(dir, 'capped');
    const store = new LocalArtifactStore(root, { maxBytes: 1000 });
    const svc = new ArtifactService({ repos: db.repos, store, runMaxBytes: 1500 });
    const grant = { kind: 'owner' } as const;
    const body = (n: number) =>
      (async function* () {
        for (let i = 0; i < n; i += 100) yield new Uint8Array(Math.min(100, n - i));
      })();
    const up = (n: number, length?: number) =>
      svc.upload({
        runId: t.run.id,
        name: 'x.bin',
        kind: 'build',
        mime: 'application/octet-stream',
        tasks: [],
        data: body(n),
        grant,
        actor: 'owner',
        ...(length !== undefined ? { length } : {}),
      });
    await expect(up(1001)).rejects.toMatchObject({ statusCode: 413 });
    await expect(up(5000, 5000)).rejects.toMatchObject({ statusCode: 413 });
    expect((await up(900)).size).toBe(900);
    // 600 bytes left for the run.
    await expect(up(700)).rejects.toMatchObject({ statusCode: 413 });
    expect((await up(600)).size).toBe(600);
    await expect(up(1)).rejects.toMatchObject({ statusCode: 413, message: /reached 1500 bytes/ });
    const files = (await readdir(root, { recursive: true })).filter((f) => f.endsWith('.part'));
    expect(files).toEqual([]);
  });

  it('gc removes expired artifacts but keeps those of open tasks', async () => {
    const t = fixture();
    let now = Date.parse('2026-11-25T12:00:00Z');
    const store = new LocalArtifactStore(join(dir, 'gc'), { maxBytes: 10_000 });
    const svc = new ArtifactService({ repos: db.repos, store, now: () => now });
    const up = (name: string, kind: 'log' | 'screenshot', tasks: string[] = []) =>
      svc.upload({
        runId: t.run.id,
        name,
        kind,
        mime: 'text/plain',
        tasks,
        data: (async function* () {
          yield new TextEncoder().encode(name);
        })(),
        grant: { kind: 'owner' },
        actor: 'owner',
      });
    // The run's task (open) is linked automatically: nothing of this run goes while it is open.
    const log = await up('run.log', 'log');
    const shot = await up('shot.png', 'screenshot');
    now += 15 * 24 * 3600 * 1000; // logs expire after 14 days, screenshots after 30
    expect(await svc.gc()).toEqual({ removed: 0, bytes: 0, kept_for_open_tasks: 1 });
    db.repos.tasks.update(t.task.id, { status: 'done' } as never);
    expect(await svc.gc()).toEqual({ removed: 1, bytes: 7, kept_for_open_tasks: 0 });
    expect(db.repos.artifacts.get(log.id)).toBeUndefined();
    expect(db.repos.artifacts.get(shot.id)).toBeDefined();
    now += 20 * 24 * 3600 * 1000;
    expect((await svc.gc()).removed).toBe(1);
    expect(
      await store.get(db.repos.artifacts.get(shot.id)?.store_ref ?? '2026-11/00000000-0000-0000-0000-000000000000'),
    ).toBeNull();
  });
});
