// VM-2222: importing an archive into an existing project replaces or merges the project's config and definition of done
// with a raw UPDATE: no new version, no history entry, no `config.changed` event, no validation. The settings it had
// are gone for good (no revert, no undo), an editor that still holds the old version writes over the import without a
// 409, and settings this version cannot read are stored, after which the project's config page answers 500.
// A settings import inserts global skills (and pipelines) without a history entry: the first edit cannot be reverted.
// Expected (SPEC §17.18): every version of config layers and project settings is kept, written in the same transaction
// as the change; §17.1: a stale If-Match answers 409; the same settings by PATCH are refused with 400.
import type {
  HistoryEntry,
  Project,
  ProjectArchive,
  ProjectImportResult,
  SettingsArchive,
  Skill,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: Object.assign(new FakeGitProvider(), { name: 'builtin' }),
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() };
}

const OWN = { workflow: { max_dev_runs: 7 }, gates: ['deploy', 'publish'] };
const stored = (id: string) => db.repos.projects.get(id)!;

/** A project with settings of its own and a template project's archive. */
async function setup(): Promise<{ project: Project; archive: ProjectArchive }> {
  const template = (await call<Project>('POST', '/projects', { name: 'Template', key_prefix: 'TP' })).body;
  expect((await call('PATCH', `/projects/${template.slug}/config`, { workflow: { max_dev_runs: 2 } })).status).toBe(200);
  expect((await call('PATCH', `/projects/${template.slug}`, { definition_of_done: 'From the template.' })).status).toBe(200);
  const archive = (await call<ProjectArchive>('GET', `/projects/${template.slug}/export?only=settings`)).body;
  const project = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
  expect((await call('PATCH', `/projects/${project.slug}/config`, OWN)).status).toBe(200);
  expect((await call('PATCH', `/projects/${project.slug}`, { definition_of_done: 'My own rules.' })).status).toBe(200);
  return { project: stored(project.id), archive };
}

describe('VM-2222 import into an existing project and its history', () => {
  for (const settings of ['replace', 'merge'] as const) {
    it(`settings: ${settings} is a new version, so the settings it had can be brought back`, async () => {
      const { project, archive } = await setup();
      const res = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: project.slug, settings });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const after = stored(project.id);
      expect(after.config_overrides).toMatchObject({ workflow: { max_dev_runs: 2 } });
      expect(after.definition_of_done).toBe('From the template.');

      const newest = (await call<{ items: HistoryEntry[] }>('GET', `/history?entity=project&id=${project.id}`)).body
        .items[0]!;
      expect(newest.data, 'newest recorded version').toMatchObject({
        config_overrides: after.config_overrides,
        definition_of_done: after.definition_of_done,
      });
      expect(after.version).toBeGreaterThan(project.version);
    });
  }

  it('an edit based on the version before the import is refused', async () => {
    const { project, archive } = await setup();
    const res = await call('POST', '/projects/import', { archive, into: project.slug, settings: 'replace' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    // The Settings page was open since before the import and saves its definition of done.
    const stale = await call('PATCH', `/projects/${project.slug}`, { definition_of_done: 'My own rules, v2.' }, {
      'if-match': `"${project.version}"`,
    });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
  });

  it('is announced like every other change of the settings', async () => {
    const { project, archive } = await setup();
    const changed = () =>
      db.repos.events.list({ project_id: project.id, limit: 200 }).filter((e) => e.type === 'config.changed').length;
    const before = changed();
    expect(before).toBeGreaterThan(0); // control: the PATCH of the setup was announced
    const res = await call('POST', '/projects/import', { archive, into: project.slug, settings: 'replace' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(changed()).toBeGreaterThan(before);
  });

  it('settings this version cannot read never make the project unusable', async () => {
    const { project, archive } = await setup();
    const odd = { workflow: { max_dev_runs: 'many' }, of_a_newer_version: { a: 1 } };
    expect((await call('PATCH', `/projects/${project.slug}/config`, odd)).status).toBe(400); // control
    (archive.project as Record<string, unknown>).config_overrides = odd;
    const res = await call('POST', '/projects/import', { archive, into: project.slug, settings: 'replace' });
    const read = await call('GET', `/projects/${project.slug}/config?effective=1`);
    expect(read.status, `import ${res.status}, then ${JSON.stringify(read.body).slice(0, 300)}`).toBe(200);
  });

  it('a global skill that a settings import brought can be reverted after its first edit', async () => {
    const md = (text: string) => `---\nname: release\ndescription: How we release.\n---\n\n${text}\n`;
    const made = await call<Skill>('POST', '/skills', { content: md('First text.') });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const archive = (await call<SettingsArchive>('GET', '/settings/export')).body;
    expect((await call('DELETE', `/skills/${made.body.id}`)).status).toBeLessThan(300); // as on a fresh master
    const res = await call('POST', '/settings/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const skill = db.repos.skills.byName(null, 'release')!;
    expect((await call('PATCH', `/skills/${skill.id}`, { content: md('Second text.') })).status).toBe(200);
    const back = await call('POST', '/history/revert', { entity: 'skill', id: skill.id, version: skill.version });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(db.repos.skills.get(skill.id)!.content).toBe(md('First text.'));
  });
});
