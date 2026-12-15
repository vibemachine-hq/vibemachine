// VM-1993: a project archive or settings archive from before VM-1735 keeps run instructions in
// `prompt_builder[.<mode>].extra`. Import stores/patches the config as it is; the read path and the patch migration
// drop the key, so the imported project's (or master's) runs silently lose the instructions — no rules prompt, no
// notice until some later master start's sweep. Expected: the instructions become the layer's rules like the VM-1735
// data migration and template apply do ("A template saved before VM-1735 keeps run instructions in its config: they
// become the project's rules", template-service.ts:327; SPEC §6.3.2; rules-migration.ts "Runs get the same text").
import type { Project, ProjectArchive, ProjectImportResult, SettingsArchive, SettingsImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const TEXT = 'Always run pnpm lint before a task goes to review.';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(m: 'GET' | 'POST', url: string, payload?: object) => Promise<{ status: number; body: T }>;
}
async function master(): Promise<Master> {
  const db = memoryDb();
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
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

describe('VM-1993 importing archives from before VM-1735 (prompt_builder extras)', () => {
  it("project import: the archived dev instructions become the new project's rules.dev", async () => {
    const project = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${project.slug}/export`)).body;
    // What a pre-VM-1735 master exported: the instructions in the project's config, no rules prompt.
    (archive.project as Record<string, unknown>).config_overrides = { prompt_builder: { dev: { extra: TEXT } } };

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const copy = imp.body.project!;
    const rules = dst.db.repos.prompts.getByName(copy.id, 'rules.dev');
    expect(
      rules?.body,
      `stored config ${JSON.stringify(dst.db.repos.projects.get(copy.id)!.config_overrides)}; notes ${JSON.stringify(imp.body.notes)}`,
    ).toBe(TEXT);
  });

  it("settings import: the archived global instructions become the master's rules", async () => {
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    // A settings archive of a master from 2026-12-11/12 (VM-1543 shipped before VM-1735).
    (archive as { config: Record<string, unknown> }).config = { prompt_builder: { extra: TEXT } };

    const imp = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect([200, 201], JSON.stringify(imp.body)).toContain(imp.status);
    const rules = dst.db.repos.prompts.getByName(null, 'rules');
    expect(
      rules?.body,
      `global config ${JSON.stringify(dst.db.repos.config.get()?.data ?? null)}; import ${JSON.stringify(imp.body).slice(0, 300)}`,
    ).toBe(TEXT);
  });
});
