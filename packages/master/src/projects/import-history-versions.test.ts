// VM-2248 (bug hunt VM-2222): a project import writes the archived versions 1..N of the *source* project under the target project's id, and
// writes the imported settings with a raw UPDATE that is no version. A new project starts again at version 1, so "the
// version before" its first edit is the source's version 1 (its empty config): a revert or an undo of that edit throws
// the whole imported config and definition of done away. An existing project that gets an archive of another project
// has two entries per version number: a revert to its own version turns it into the archived project, name included.
// Expected (SPEC §17.18): every version of the project settings is kept; a revert to the version before a change, and
// an undo by actor, restore the state right before that change (§17.16: the archive travels "with versions").
import type { HistoryEntry, Pipeline, Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(
    m: 'GET' | 'POST' | 'PUT' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}
async function master(start?: number): Promise<Master> {
  const db = memoryDb(start);
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: Object.assign(new FakeGitProvider(), { name: 'builtin' }),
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
  return { db, app, call };
}

let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await master();
  dst = await master(Date.parse('2026-12-01T10:00:00.000Z')); // the import happens after the export
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

const CONFIG = { workflow: { max_dev_runs: 5 }, gates: ['deploy', 'publish'] };
const stored = (m: Master, id: string) => m.db.repos.projects.get(id)!;

/** A source project with real settings, exported and imported on the other master. */
async function imported(): Promise<Project> {
  const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
  expect((await src.call('PATCH', `/projects/${p.slug}/config`, CONFIG)).status).toBe(200);
  expect((await src.call('PATCH', `/projects/${p.slug}`, { definition_of_done: 'Tests are green.' })).status).toBe(200);
  const archive = (await src.call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
  const res = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const copy = res.body.project!;
  expect(stored(dst, copy.id)).toMatchObject({ config_overrides: CONFIG, definition_of_done: 'Tests are green.' });
  return copy;
}

describe('VM-2248 history of an imported project', () => {
  it('reverting the first edit after an import brings back the imported settings', async () => {
    const copy = await imported();
    const before = stored(dst, copy.id);
    expect((await dst.call('PATCH', `/projects/${copy.slug}`, { description: 'a small edit' })).status).toBe(200);
    expect(stored(dst, copy.id).version).toBe(before.version + 1);

    const back = await dst.call('POST', '/history/revert', { entity: 'project', id: copy.id, version: before.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(stored(dst, copy.id)).toMatchObject({
      config_overrides: CONFIG,
      definition_of_done: 'Tests are green.',
    });
  });

  it('undoing one edit by actor and time brings back the imported settings', async () => {
    const copy = await imported();
    expect((await dst.call('PATCH', `/projects/${copy.slug}`, { description: 'a small edit' })).status).toBe(200);
    const edit = dst.db.repos.history.list('project', copy.id, 1)[0]!;
    expect(edit.data).toMatchObject({ description: 'a small edit' });
    const undone = await dst.call('POST', '/history/undo', { actor: 'owner', since: edit.at, dry_run: false });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(undone.body).toMatchObject({ items: [{ entity: 'project', action: 'revert', applied: true }] });
    expect(stored(dst, copy.id)).toMatchObject({
      description: '',
      config_overrides: CONFIG,
      definition_of_done: 'Tests are green.',
    });
  });

  it('the history list shows every version number once, the newest being the current one', async () => {
    const copy = await imported();
    const items = (await dst.call<{ items: HistoryEntry[] }>('GET', `/history?entity=project&id=${copy.id}&limit=200`))
      .body.items;
    const versions = items.map((h) => h.version);
    expect(versions).toEqual([...new Set(versions)]);
    expect(items[0]!.version).toBe(stored(dst, copy.id).version);
    expect(items[0]!.data).toMatchObject({ config_overrides: CONFIG });
  });

  it('an existing project keeps its own versions: a revert to one of them never turns it into the archived project', async () => {
    const other = (await src.call<Project>('POST', '/projects', { name: 'Other', key_prefix: 'OT' })).body;
    expect((await src.call('PATCH', `/projects/${other.slug}/config`, CONFIG)).status).toBe(200);
    expect((await src.call('PATCH', `/projects/${other.slug}`, { definition_of_done: 'Other rules.' })).status).toBe(
      200,
    );
    await src.call('POST', `/projects/${other.slug}/tasks`, { title: 'Alpha' });
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${other.slug}/export`)).body;

    const mine = (await dst.call<Project>('POST', '/projects', { name: 'Mine', key_prefix: 'MI' })).body;
    const own = { workflow: { max_dev_runs: 1 } };
    expect((await dst.call('PATCH', `/projects/${mine.slug}/config`, own)).status).toBe(200);
    expect((await dst.call('PATCH', `/projects/${mine.slug}`, { definition_of_done: 'My rules.' })).status).toBe(200);
    const before = stored(dst, mine.id);
    const res = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive, into: mine.slug });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    // The owner does not like the imported settings and goes back to the version the project had before the import.
    const back = await dst.call('POST', '/history/revert', { entity: 'project', id: mine.id, version: before.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const now = stored(dst, mine.id);
    expect({ name: now.name, dod: now.definition_of_done, config: now.config_overrides }).toEqual({
      name: 'Mine',
      dod: 'My rules.',
      config: own,
    });
  });

  it('a pipeline that arrives switched off stays off when its first edit is reverted', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const made = await src.call<Pipeline>('POST', '/pipelines', {
      project: p.slug,
      name: 'deploy',
      triggers: [{ type: 'schedule', cron: '0 3 * * *' }],
      steps: [{ name: 'ping', target: { http: { url: 'https://example.com/' } } }],
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.enabled).toBe(true);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
    const copy = (await dst.call<ProjectImportResult>('POST', '/projects/import', { archive })).body.project!;
    const row = dst.db.repos.pipelines.list().find((x) => x.project_id === copy.id)!;
    expect(row.enabled, 'imported pipelines arrive switched off').toBe(false);

    expect((await dst.call('PATCH', `/pipelines/${row.id}`, { description: 'edited' })).status).toBe(200);
    const back = await dst.call('POST', '/history/revert', { entity: 'pipeline', id: row.id, version: row.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(dst.db.repos.pipelines.get(row.id)!.enabled).toBe(false);
  });

  it('control: on the source the same revert keeps the settings', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await src.call('PATCH', `/projects/${p.slug}/config`, CONFIG)).status).toBe(200);
    const before = stored(src, p.id).version;
    expect((await src.call('PATCH', `/projects/${p.slug}`, { description: 'a small edit' })).status).toBe(200);
    expect((await src.call('POST', '/history/revert', { entity: 'project', id: p.id, version: before })).status).toBe(
      200,
    );
    expect(stored(src, p.id)).toMatchObject({ config_overrides: CONFIG, description: '' });
  });

  it('a project that takes another one in lists none of its versions', async () => {
    const other = (await src.call<Project>('POST', '/projects', { name: 'Other', key_prefix: 'OT' })).body;
    expect((await src.call('PATCH', `/projects/${other.slug}/config`, CONFIG)).status).toBe(200);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${other.slug}/export`)).body;
    const mine = (await dst.call<Project>('POST', '/projects', { name: 'Mine', key_prefix: 'MI' })).body;
    expect((await dst.call('POST', '/projects/import', { archive, into: mine.slug })).status).toBe(201);
    const versions = dst.db.repos.history.list('project', mine.id);
    expect(versions.map((h) => h.data.name)).toEqual(versions.map(() => 'Mine'));
    expect(versions[0]!.version).toBe(stored(dst, mine.id).version);
  });

  it('reverting the import gives an existing project its settings back', async () => {
    const other = (await src.call<Project>('POST', '/projects', { name: 'Other', key_prefix: 'OT' })).body;
    expect((await src.call('PATCH', `/projects/${other.slug}/config`, CONFIG)).status).toBe(200);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${other.slug}/export?only=settings`)).body;
    const mine = (await dst.call<Project>('POST', '/projects', { name: 'Mine', key_prefix: 'MI' })).body;
    const own = { workflow: { max_dev_runs: 1 } };
    expect((await dst.call('PATCH', `/projects/${mine.slug}/config`, own)).status).toBe(200);
    const before = stored(dst, mine.id).version;
    const res = await dst.call('POST', '/projects/import', { archive, into: mine.slug, settings: 'replace' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(stored(dst, mine.id)).toMatchObject({ version: before + 1, config_overrides: CONFIG });
    const back = await dst.call('POST', '/history/revert', { entity: 'project', id: mine.id, version: before });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(stored(dst, mine.id).config_overrides).toEqual(own);
  });

  it('settings this version cannot read refuse the import, on a dry run too, and create nothing', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
    (archive.project as Record<string, unknown>).config_overrides = { workflow: { max_dev_runs: 'many' } };
    const count = dst.db.repos.projects.list().length;
    for (const dry_run of [true, false]) {
      const res = await dst.call<{ error: { message: string } }>('POST', '/projects/import', { archive, dry_run });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/archived settings .*workflow\.max_dev_runs/);
    }
    expect(dst.db.repos.projects.list()).toHaveLength(count);
  });
});
