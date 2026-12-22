// VM-2222: importing an older archive (before VM-1735) into an existing project overwrites the project's own `rules`
// prompt with the rules made from the archive's old run instructions, though prompts of a name it has are kept. The
// import's note (dry run too) names the prompt it writes, but not that one of the project is replaced. The
// global controller's own project loses its rules the same way, where a prompt of a taken name refuses the import.
// Expected (SPEC §17.16, VM-1487): "prompts … of a name it has … are kept as they are", internal project: 409 on a
// taken name (VM-1542); VM-2028 only turns the old instructions into rules prompts of the archive.
import type { Project, ProjectArchive, ProjectImportResult, Prompt } from '@vibem/shared';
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

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) {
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
  (archive.project as Record<string, unknown>).config_overrides = { prompt_builder: { extra: 'Archived instructions.' } };
  archive.entities.prompts = [];
  archive.entities.prompt_versions = [];
  return archive;
}

describe('VM-2222 rules of an older archive over an existing project', () => {
  it('the rules the project has are kept', async () => {
    const archive = await oldArchive();
    const p = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await call('PUT', `/projects/${p.slug}/prompts/rules`, { body: MINE })).status).toBe(200);
    const res = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: p.slug });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const now = (await call<Prompt>('GET', `/projects/${p.slug}/prompts/rules`)).body;
    expect(now.body, `import notes: ${res.body.notes.join(' | ')}`).toBe(MINE);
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
    const now = (await call<Prompt>('GET', `/projects/${internal.id}/prompts/rules`)).body;
    expect(now.body, `import ${res.status}: ${(res.body.notes ?? []).join(' | ')}`).toBe(MINE);
  });
});
