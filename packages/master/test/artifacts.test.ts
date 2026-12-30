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

    // A stale If-Match deletes nothing (VM-2366).
    const stale = await app.inject({
      method: 'DELETE',
      url: `/api/v1/artifacts/${json.body.id}`,
      headers: { authorization: `Bearer ${owner}`, 'if-match': '"99"' },
    });
    expect(stale.json()).toMatchObject({ error: { code: 'version_conflict' } });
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
    // The owner and the project's controller remove artifacts (task VM-344); run tokens and other controllers do not.
    const del = (id: string, token: string) =>
      app.inject({ method: 'DELETE', url: `/api/v1/artifacts/${id}`, headers: { authorization: `Bearer ${token}` } });
    expect((await del(mine.body.id, runToken)).statusCode).toBe(403);
    expect((await del(mine.body.id, otherCtl)).statusCode).toBe(403);
    expect((await del(mine.body.id, ownCtl)).statusCode).toBe(200);
    expect((await get(`/artifacts/${mine.body.id}`)).statusCode).toBe(404);
    expect(db.repos.events.list({ type: 'artifact.deleted' })[0]).toMatchObject({
      actor: expect.stringMatching(/^controller/),
      project_id: t.project.id,
    });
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
    expect(await svc.gc()).toEqual({ removed: 0, bytes: 0, kept_for_open_tasks: 1, kept_for_builds: 0 });
    db.repos.tasks.update(t.task.id, { status: 'done' } as never);
    expect(await svc.gc()).toEqual({ removed: 1, bytes: 7, kept_for_open_tasks: 0, kept_for_builds: 0 });
    expect(db.repos.artifacts.get(log.id)).toBeUndefined();
    expect(db.repos.artifacts.get(shot.id)).toBeDefined();
    now += 20 * 24 * 3600 * 1000;
    expect((await svc.gc()).removed).toBe(1);
    expect(
      await store.get(db.repos.artifacts.get(shot.id)?.store_ref ?? '2026-11/00000000-0000-0000-0000-000000000000'),
    ).toBeNull();
  });
});

describe('task attachments (task VM-147)', () => {
  const attach = (taskId: string, attachments: { name: string; mime?: string; data: string }[], token = owner) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/attachments`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { attachments },
    });
  const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64');

  it('stores images as screenshots and files as attachments linked to the task without a run; lists them with run artifacts', async () => {
    const t = fixture();
    const res = await attach(t.task.id, [
      { name: 'broken layout.png', mime: 'image/png', data: b64(PNG) },
      { name: 'server.log', mime: 'text/plain', data: b64('GET /checkout 500\n') },
    ]);
    expect(res.statusCode).toBe(201);
    const items = (res.json() as { items: Artifact[] }).items;
    expect(items.map((a) => [a.kind, a.mime, a.run_id, a.task_ids])).toEqual([
      ['screenshot', 'image/png', null, [t.task.id]],
      ['attachment', 'text/plain', null, [t.task.id]],
    ]);
    expect(items[0]!.name).toMatch(/^\d{6}-broken layout\.png$/);
    // The content is served like any artifact.
    const content = await get(`/artifacts/${items[1]!.id}/content`);
    expect(content.body).toBe('GET /checkout 500\n');
    // A run's artifact linked to the task shows up too; another task's does not.
    await upload(t.run.id, 'name=report.xml&kind=test_report', Buffer.from('<testsuite/>'), 'application/xml');
    await attach(t.extra.id, [{ name: 'other.txt', data: b64('x') }]);
    const list = (await get(`/tasks/${t.task.id}/attachments`)).json() as { items: Artifact[] };
    expect(list.items.map((a) => a.kind).sort()).toEqual(['attachment', 'screenshot', 'test_report']);
    // Filter by kind, and the owner deletes one.
    // The board's paperclip counts only files without a run (VM-2720).
    const own = (await get(`/artifacts?project=${t.task.project_id}&filter[run_id]=null`)).json() as {
      items: Artifact[];
    };
    expect(own.items).toHaveLength(3); // two here, one of the other task
    expect(own.items.every((a) => a.run_id === null)).toBe(true);
    const shots = (await get(`/tasks/${t.task.id}/attachments?filter[kind]=screenshot`)).json() as {
      items: Artifact[];
    };
    expect(shots.items).toHaveLength(1);
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/artifacts/${shots.items[0]!.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(del.statusCode).toBe(200);
    expect(((await get(`/tasks/${t.task.id}/attachments`)).json() as { items: Artifact[] }).items).toHaveLength(2);
    // An event names the task.
    const ev = db.repos.events.list({ type: 'artifact.created' } as never) as unknown as { task_id: string | null }[];
    expect(ev.some((e) => e.task_id === t.task.id)).toBe(true);
  });

  it('validates like message attachments: empty, too many, a too large image, an unsupported type', async () => {
    const t = fixture();
    expect((await attach(t.task.id, [])).statusCode).toBe(400);
    const empty = await attach(t.task.id, [{ name: 'a.txt', data: '' }]);
    expect(empty.statusCode).toBe(400);
    db.repos.projects.update(t.project.id, {
      config_overrides: { attachments: { max_files: 2, image_max_mb: 0.001, file_types: ['text/*'] } },
    } as never);
    const many = await attach(
      t.task.id,
      ['a', 'b', 'c'].map((n) => ({ name: `${n}.txt`, data: b64(n) })),
    );
    expect(many.statusCode).toBe(400);
    expect(many.body).toContain('attachments.max_files');
    const big = await attach(t.task.id, [{ name: 'big.png', data: b64(PNG) }]);
    expect(big.statusCode).toBe(413);
    const zip = await attach(t.task.id, [
      { name: 'a.zip', mime: 'application/zip', data: b64(Buffer.from([0x50, 0x4b, 3, 4, 0])) },
    ]);
    expect(zip.statusCode).toBe(415);
    expect(((await get(`/tasks/${t.task.id}/attachments`)).json() as { items: Artifact[] }).items).toEqual([]);
  });

  it('secrets in text files are redacted before they are stored', async () => {
    const t = fixture();
    const key = `sk-ant-api03-${'a'.repeat(90)}`;
    const res = await attach(t.task.id, [{ name: 'env.txt', data: b64(`ANTHROPIC_API_KEY=${key}\n`) }]);
    expect(res.statusCode).toBe(201);
    const id = (res.json() as { items: Artifact[] }).items[0]!.id;
    expect((await get(`/artifacts/${id}/content`)).body).not.toContain(key);
  });

  it('run tokens attach only to their run’s tasks and the tasks they filed; controllers only in their project, where they replace one', async () => {
    const t = fixture();
    const file = [{ name: 'note.txt', data: b64('hi') }];
    const runToken = tokens.create({ scope: `run:${t.run.id}` }).secret;
    expect((await attach(t.task.id, file, runToken)).statusCode).toBe(201);
    expect((await attach(t.extra.id, file, runToken)).statusCode).toBe(403);
    // VM-1773: a task the run filed is its own to attach to (a research run's screenshots on its findings).
    const filed = db.repos.tasks.create({
      project_id: t.project.id,
      title: 'Cut-off label',
      created_by: `run:${t.run.id}`,
    } as never);
    expect((await attach(filed.id, file, runToken)).statusCode).toBe(201);
    const ownCtl = tokens.create({ scope: `controller:${t.project.id}` }).secret;
    const otherCtl = tokens.create({ scope: `controller:${t.other.id}` }).secret;
    const made = await attach(t.extra.id, file, ownCtl);
    expect(made.statusCode).toBe(201);
    expect((await attach(t.extra.id, file, otherCtl)).statusCode).toBe(403);
    expect((await get(`/tasks/${t.extra.id}/attachments`, otherCtl)).statusCode).toBe(403);
    expect((await get(`/tasks/${t.extra.id}/attachments`, ownCtl)).statusCode).toBe(200);
    // Replace (task VM-344): the controller removes the wrong file and attaches the right one; a run cannot remove.
    const wrong = (made.json() as { items: Artifact[] }).items[0]!.id;
    const del = (token: string) =>
      app.inject({
        method: 'DELETE',
        url: `/api/v1/artifacts/${wrong}`,
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await del(runToken)).statusCode).toBe(403);
    expect((await del(otherCtl)).statusCode).toBe(403);
    expect((await del(ownCtl)).statusCode).toBe(200);
    expect((await attach(t.extra.id, [{ name: 'right.txt', data: b64('ok') }], ownCtl)).statusCode).toBe(201);
    const left = (await get(`/tasks/${t.extra.id}/attachments`, ownCtl)).json() as { items: Artifact[] };
    expect(left.items.map((a) => a.name.replace(/^\d{6}-/, ''))).toEqual(['right.txt']);
    const missing = await attach('DEMO-999', file);
    expect(missing.statusCode, missing.body).toBe(404);
  });

  it('retention keeps a task attachment while the task is open', async () => {
    const t = fixture();
    let now = Date.parse('2026-11-30T10:00:00Z');
    const store = new LocalArtifactStore(join(dir, 'retention'), { maxBytes: 1_000_000 });
    const svc = new ArtifactService({ repos: db.repos, store, now: () => now });
    const [a] = await svc.attachToTask({
      task: t.task,
      files: [
        {
          name: 'x.txt',
          mime: 'text/plain',
          kind: 'file',
          size: 1,
          data: async function* () {
            yield Buffer.from('x');
          },
        },
      ],
      actor: 'owner',
    });
    expect(a!.run_id).toBeNull();
    now += 400 * 24 * 3600 * 1000;
    expect(await svc.gc()).toEqual({ removed: 0, bytes: 0, kept_for_open_tasks: 1, kept_for_builds: 0 });
    db.repos.tasks.update(t.task.id, { status: 'done' } as never);
    expect((await svc.gc()).removed).toBe(1);
  });
});

describe('uploads for large attachments (task VM-2106)', () => {
  const stage = (body: Buffer, query: string, token = owner, mime = 'application/octet-stream') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/uploads?${query}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': mime },
      payload: body,
    });

  it('a file uploaded raw is attached to a task by its id; only its uploader may use it; the limit is enforced', async () => {
    const t = fixture();
    const big = Buffer.alloc(8 * 1024 * 1024, 0x61);
    big.write('id,name\n', 0);
    const up = await stage(big, 'name=export.csv&project=demo', owner, 'text/csv');
    expect(up.statusCode).toBe(201);
    const staged = up.json() as { id: string; size: number; mime: string; name: string; expires_at: string };
    expect(staged).toMatchObject({ size: big.length, mime: 'text/csv', name: 'export.csv' });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.task.id}/attachments`,
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      payload: { attachments: [{ name: 'export.csv', mime: 'text/csv', upload_id: staged.id }] },
    });
    expect(res.statusCode).toBe(201);
    const [item] = (res.json() as { items: Artifact[] }).items;
    expect(item).toMatchObject({ kind: 'attachment', size: big.length, mime: 'text/csv' });
    const content = await get(`/artifacts/${item!.id}/content`);
    expect(createHash('sha256').update(content.rawPayload).digest('hex')).toBe(
      createHash('sha256').update(big).digest('hex'),
    );
    // A run token cannot attach the owner's upload: to it the id does not exist.
    const runToken = tokens.create({ scope: `run:${t.run.id}` }).secret;
    const stolen = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.task.id}/attachments`,
      headers: { authorization: `Bearer ${runToken}`, 'content-type': 'application/json' },
      payload: { attachments: [{ name: 'export.csv', upload_id: staged.id }] },
    });
    expect(stolen.statusCode).toBe(404);
    // Neither data nor an upload: refused by the schema.
    const empty = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${t.task.id}/attachments`,
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      payload: { attachments: [{ name: 'x.csv' }] },
    });
    expect(empty.statusCode).toBe(400);
    // The project's limit applies to the upload itself: 413 with the limit named.
    db.repos.projects.create({
      slug: 'tight',
      name: 'Tight',
      config_overrides: { attachments: { file_max_mb: 2, image_max_mb: 1 } },
    });
    const over = await stage(Buffer.alloc(3 * 1024 * 1024), 'name=big.bin&project=tight');
    expect(over.statusCode).toBe(413);
    expect((over.json() as { error: { message: string } }).error.message).toBe(
      'big.bin is larger than 2 MB (config attachments.file_max_mb)',
    );
    expect(await readdir(join(dir, 'uploads'))).toHaveLength(1);
  });
});
