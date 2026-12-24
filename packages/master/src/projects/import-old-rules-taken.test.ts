// VM-2294 (found by VM-2222): run instructions of an archive from before VM-1735 are rules prompts of the archive, so the
// import treats them like any archived prompt of a name the project has: an existing project keeps its own (SPEC §17.16,
// VM-1487), the global controller's project refuses the archive (VM-1542).
import type { Project, ProjectArchive, ProjectImportResult, Prompt } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  payload?: object,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const MINE = 'My project rules: never touch the billing code.\n';

/** The archive of a project of the time before VM-1735: run instructions as config, no rules prompt. */
async function oldArchive(): Promise<ProjectArchive> {
  const p = (await call<Project>('POST', '/projects', { name: 'Template', key_prefix: 'TP' })).body;
  const archive = (await call<ProjectArchive>('GET', `/projects/${p.slug}/export`)).body;
  (archive.project as Record<string, unknown>).config_overrides = {
    prompt_builder: { extra: 'Archived instructions.' },
  };
  archive.entities.prompts = [];
  archive.entities.prompt_versions = [];
  return archive;
}

describe('rules of an older archive over an existing project', () => {
  it('the rules the project has are kept', async () => {
    const archive = await oldArchive();
    const p = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await call('PUT', `/projects/${p.slug}/prompts/rules`, { body: MINE })).status).toBe(200);
    const res = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: p.slug });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.changes?.skipped).toMatchObject({ prompts: 1 });
    expect(res.body.counts.prompts).toBe(0);
    const now = (await call<Prompt>('GET', `/projects/${p.slug}/prompts/rules`)).body;
    expect(now.body, `import notes: ${res.body.notes.join(' | ')}`).toBe(MINE);
  });

  it('without rules of its own the project gets them, and the dry run counts them', async () => {
    const archive = await oldArchive();
    const p = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const dry = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: p.slug, dry_run: true });
    expect(dry.body.counts.prompts).toBe(1);
    expect(db.repos.prompts.getByName(p.id, 'rules')).toBeUndefined();
    expect((await call('POST', '/projects/import', { archive, into: p.slug })).status).toBe(201);
    const rules = db.repos.prompts.getByName(p.id, 'rules')!;
    expect(rules).toMatchObject({ body: 'Archived instructions.', version: 1, agent_editable: false });
    expect((await call('PUT', `/projects/${p.slug}/prompts/rules`, { body: MINE })).status).toBe(200);
    expect(db.repos.prompts.getByName(p.id, 'rules')!.version).toBe(2);
  });

  it('control: a rules prompt that is in the archive itself does not replace the one the project has', async () => {
    const t = (await call<Project>('POST', '/projects', { name: 'Template', key_prefix: 'TP' })).body;
    expect((await call('PUT', `/projects/${t.slug}/prompts/rules`, { body: 'Archived rules.\n' })).status).toBe(200);
    const archive = (await call<ProjectArchive>('GET', `/projects/${t.slug}/export`)).body;
    const p = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await call('PUT', `/projects/${p.slug}/prompts/rules`, { body: MINE })).status).toBe(200);
    expect((await call('POST', '/projects/import', { archive, into: p.slug })).status).toBe(201);
    expect((await call<Prompt>('GET', `/projects/${p.slug}/prompts/rules`)).body.body).toBe(MINE);
  });

  it('the global controller keeps its own rules when an older archive of its project is imported', async () => {
    // Its project is created by the first message (409 here: no node to start the session on).
    await call('POST', '/controller', { text: 'Hello.' });
    const internal = db.repos.projects.list().find((p) => p.internal)!;
    expect((await call('PUT', `/projects/${internal.id}/prompts/rules`, { body: MINE })).status).toBe(200);
    const archive = await oldArchive();
    archive.source.internal = true;
    const res = await call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(res.status).toBe(409);
    const now = (await call<Prompt>('GET', `/projects/${internal.id}/prompts/rules`)).body;
    expect(now.body, `import ${res.status}: ${(res.body.notes ?? []).join(' | ')}`).toBe(MINE);
  });
});
