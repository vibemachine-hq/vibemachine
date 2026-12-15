/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: import into an existing project deep-merges the archive's raw config_overrides into the project's layer.
// An archive from before VM-1784 names `parallel.dev_runs`; the project already has `workflow.*`, and the read-time
// migration lets "a workflow.* key set in the same layer" win, so the archived value silently loses — while the dry
// run lists it as a change. Expected: "its config merges with the archived one (the archive wins per key)" (SPEC
// §17.16, VM-1487); the archived layer should be read in its current form (migrateConfigLayer) before the merge.
import type { Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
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

async function call<T = Record<string, any>>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}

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

describe('VM-1993 import into a project: an archive from before VM-1784 (parallel.*)', () => {
  it('the archived parallel.dev_runs wins over the project workflow settings, as the dry run says', async () => {
    const source = (await call<Project>('POST', '/projects', { name: 'Old', key_prefix: 'OLD' })).body;
    const archive = (await call<ProjectArchive>('GET', `/projects/${source.slug}/export`)).body;
    // Exported by a pre-VM-1784 master: 3 dev runs at once (parallel), 2 test sessions.
    (archive.project as Record<string, unknown>).config_overrides = { parallel: { dev_runs: 3, test_sessions: 2 } };

    const target = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const set = await call('PATCH', `/projects/${target.slug}/config`, { workflow: { mode: 'direct', max_dev_runs: 2 } });
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    const dry = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: target.slug, dry_run: true });
    expect([200, 201], JSON.stringify(dry.body)).toContain(dry.status);
    const imp = await call<ProjectImportResult>('POST', '/projects/import', { archive, into: target.slug });
    expect([200, 201], JSON.stringify(imp.body)).toContain(imp.status);

    const effective = (await call<{ effective: { workflow: Record<string, unknown> } }>(
      'GET',
      `/projects/${target.slug}/config?effective=1`,
    )).body.effective.workflow;
    const why = `dry-run changes ${JSON.stringify(dry.body.changes?.config)}; stored ${JSON.stringify(db.repos.projects.get(target.id)!.config_overrides)}`;
    expect(effective, why).toMatchObject({ mode: 'parallel', max_dev_runs: 3, max_merge_test_runs: 2 });
  });
});
