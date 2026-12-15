// VM-2026 (found by VM-1993): project import writes the archive's config_overrides verbatim, danger switches included: an archive taken
// while a project preset was on arrives with `permissions_presets.allow_all` and its allow keys active on the new
// project, and a pre-VM-1929 archive's `controllers.allow_all: true` becomes a 7-day preset at the next start's sweep.
// Expected: switches go on only with the owner password through POST /config/danger (SPEC §10 "Danger switches are
// permission presets"; decision 51); the settings archive (§17.16.1, DECISIONS 2026-12-11 "Danger switches never
// travel") and saved templates (template-service.ts NOT_COPIED) strip them.
import type { DangerState, Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { AuthService, type PasswordHasher } from '../auth/index.js';
import { TokenService } from '../auth/tokens.js';
import { sweepConfigLayers } from '../config/migrate.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';
import { memoryDb } from '../../test/db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1'; // secret-scan: allow (fake)

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(
    m: 'GET' | 'POST',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}
async function master(): Promise<Master> {
  const db = memoryDb();
  db.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  const app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    auth: new AuthService({ repos: db.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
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

const activeOn = async (m: Master, projectId: string) =>
  (await m.call<DangerState>('GET', '/config/danger')).body.active
    .filter((a) => a.project_id === projectId)
    .map((a) => a.switch);

describe('VM-2026 project import and danger switches', () => {
  it('an archive taken while the project allow_all preset was on does not turn it on in the imported project', async () => {
    const project = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const on = await src.call('POST', '/config/danger', {
      switch: 'allow_all',
      on: true,
      project: project.slug,
      password: PASSWORD,
      revert_after_minutes: 600,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(await activeOn(src, project.id)).toEqual(['allow_all']);
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${project.slug}/export`)).body;

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const copy = imp.body.project!;
    const stored = dst.db.repos.projects.get(copy.id)!.config_overrides as Record<string, unknown>;
    expect(await activeOn(dst, copy.id), `imported layer: ${JSON.stringify(stored).slice(0, 400)}`).toEqual([]);
  });

  it('a pre-VM-1929 archive with controllers.allow_all on does not become a preset at the next start', async () => {
    const project = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${project.slug}/export`)).body;
    // What a pre-VM-1929 master exported for a project whose allow_all switch was on until turned off.
    (archive.project as Record<string, unknown>).config_overrides = {
      controllers: { allow_all: true, allow_all_until: null },
    };

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const copy = imp.body.project!;
    // The next master start (app.ts onReady → sweepConfigLayers).
    sweepConfigLayers({ repos: dst.db.repos, transaction: dst.db.transaction, now: Date.now });
    const stored = dst.db.repos.projects.get(copy.id)!.config_overrides as Record<string, unknown>;
    expect(await activeOn(dst, copy.id), `imported layer: ${JSON.stringify(stored).slice(0, 400)}`).toEqual([]);
  });

  it('an archive edited to carry a preset and its keys imports without them, keeps the owner keys and says so', async () => {
    const project = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const archive = (await src.call<ProjectArchive>('GET', `/projects/${project.slug}/export`)).body;
    const until = new Date(Date.now() + 3_600_000).toISOString();
    (archive.project as Record<string, unknown>).config_overrides = {
      gates: ['deploy'],
      permissions_presets: { allow_security_changes: until },
      permissions: { project_controller: { config: { write_security: 'allow' }, tasks: { delete: 'allow' } } },
      permissions_until: { project_controller: { 'config.write_security': until } },
    };

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const stored = dst.db.repos.projects.get(imp.body.project!.id)!.config_overrides as Record<string, unknown>;
    expect(stored).toEqual({ gates: ['deploy'], permissions: { project_controller: { tasks: { delete: 'allow' } } } });
    expect(imp.body.notes.join('\n')).toContain('permissions_presets.allow_security_changes');
  });
});
