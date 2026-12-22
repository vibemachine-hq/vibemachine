// VM-2222: a project import writes the archived versions 1..N of the *source* project under the new project's id, but
// the new project row starts again at version 1 and the imported settings are never recorded as a version. "The version
// before" the first edit is then the source's version 1 (its empty config at creation): a revert or an undo of that
// one edit throws the whole imported config and definition of done away.
// Expected (SPEC §17.18): every version of the project settings is kept; a revert to the version before a change, and
// an undo by actor, restore the state right before that change (§17.16: the archive travels "with versions").
import type { HistoryEntry, Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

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

describe('VM-2222 history of an imported project', () => {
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

  it('control: on the source the same revert keeps the settings', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await src.call('PATCH', `/projects/${p.slug}/config`, CONFIG)).status).toBe(200);
    const before = stored(src, p.id).version;
    expect((await src.call('PATCH', `/projects/${p.slug}`, { description: 'a small edit' })).status).toBe(200);
    expect((await src.call('POST', '/history/revert', { entity: 'project', id: p.id, version: before })).status).toBe(200);
    expect(stored(src, p.id)).toMatchObject({ config_overrides: CONFIG, description: '' });
  });
});
