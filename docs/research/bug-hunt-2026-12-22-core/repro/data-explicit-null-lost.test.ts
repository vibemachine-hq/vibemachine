// VM-2222: a setting stored as an explicit null ("off": scheduled backups off, no budget) is lost when a settings
// archive is imported or a template is applied: the stored layer is passed as an ordinary JSON merge patch, where a
// null means "remove the key", so the built-in default comes back. The dry run promises `… → null`.
// Expected: SPEC §17.16.1 "the config merges into this master's (the archive wins per key)"; packages/shared
// config/path.ts EXPLICIT_NULL and merge.ts `mergeConfig` ("null replaces, e.g. budget.daily_usd: null removes a budget").
import type { Project, SettingsArchive, SettingsImportResult } from '@vibem/shared';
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
    m: 'GET' | 'POST' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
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

const OFF = { $null: true };
type Layer = Record<string, Record<string, unknown>>;

describe('VM-2222 explicit null settings', () => {
  it('a settings import keeps scheduled backups off', async () => {
    expect((await src.call('PATCH', '/config', { backups: { interval_hours: OFF, keep: 3 } })).status).toBe(200);
    expect(src.db.repos.config.get()!.data).toMatchObject({ backups: { interval_hours: null, keep: 3 } });
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    expect(archive.config).toMatchObject({ backups: { interval_hours: null, keep: 3 } });

    const dry = (await dst.call<SettingsImportResult>('POST', '/settings/import', { archive, dry_run: true })).body;
    expect(dry.config.join('\n')).toMatch(/backups\.interval_hours: .* → null/);
    const res = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const layer = dst.db.repos.config.get()!.data as Layer;
    expect(layer.backups?.keep).toBe(3); // control: the rest of the layer arrived
    expect(layer.backups, `import notes: ${res.body.notes.join(' | ')}`).toEqual({ interval_hours: null, keep: 3 });
  });

  it('a project created from a template keeps the explicit null of the source project', async () => {
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    expect((await src.call('PATCH', '/config', { budget: { daily_usd: 5 } })).status).toBe(200);
    expect(
      (await src.call('PATCH', `/projects/${p.slug}/config`, { budget: { daily_usd: OFF }, workflow: { max_dev_runs: 4 } }))
        .status,
    ).toBe(200);
    expect(src.db.repos.projects.get(p.id)!.config_overrides).toMatchObject({ budget: { daily_usd: null } });
    const saved = await src.call<{ name: string }>('POST', `/projects/${p.slug}/template`, { name: 'base' });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const made = await src.call<Project>('POST', '/projects', { name: 'Second', key_prefix: 'SE', template: saved.body.name });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const layer = src.db.repos.projects.get(made.body.id)!.config_overrides as Layer;
    expect(layer.workflow?.max_dev_runs).toBe(4); // control
    expect(layer.budget).toEqual({ daily_usd: null });
  });
});
