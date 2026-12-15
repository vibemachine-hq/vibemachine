/* eslint-disable @typescript-eslint/no-explicit-any -- API and config bodies are inspected loosely in assertions */
// VM-1993: since VM-1928/1929 a danger switch is a preset marker plus allow keys in `permissions.<controller role>` /
// `permissions_until`; the settings archive's withoutDanger() strips only the marker (and the old controllers.*
// keys), so an archive exported while a global preset is on carries the grants themselves into the import.
// Expected: "danger switches and their *_until never [travel]: they go on only with the password" (SPEC §17.16.1;
// DECISIONS 2026-12-11 "Danger switches never travel"); enforcement reads only permissions (SPEC §10), so the grants
// must not travel either, and the archive's ordinary settings must still import.
import type { SettingsArchive, SettingsImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { AuthService, type PasswordHasher } from '../../../../packages/master/src/auth/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1'; // secret-scan: allow (fake)

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(m: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => Promise<{ status: number; body: T }>;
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

describe('VM-1993 settings archive taken while a global danger preset is on', () => {
  it("imports the ordinary settings and none of the preset's grants", async () => {
    expect((await src.call('PATCH', '/config', { context: { repo_map_tokens: 1200 } })).status).toBe(200);
    const on = await src.call('POST', '/config/danger', {
      switch: 'allow_security_changes',
      on: true,
      password: PASSWORD,
      revert_after_minutes: 600,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    const archive = (await src.call<SettingsArchive>('GET', '/settings/export')).body;
    const carried = (archive.config as Record<string, unknown>).permissions;

    const imp = await dst.call<SettingsImportResult>('POST', '/settings/import', { archive });
    expect([200, 201], JSON.stringify(imp.body)).toContain(imp.status);
    const data = (dst.db.repos.config.get()?.data ?? {}) as Record<string, any>;
    const why = `archive permissions ${JSON.stringify(carried)}; import notes ${JSON.stringify(imp.body.notes)}; dst ${JSON.stringify(data).slice(0, 300)}`;
    // The archive's ordinary setting is imported ...
    expect(data.context?.repo_map_tokens, why).toBe(1200);
    // ... and the switch's grants did not travel.
    expect(data.permissions?.project_controller, why).toBeUndefined();
    expect(data.permissions?.global_controller, why).toBeUndefined();
  });
});
