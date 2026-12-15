// VM-1993: a history revert to a config version saved before VM-1929 brings back the old danger switch keys
// (`controllers.allow_*`); the revert check only looks at `permissions_presets` and danger mode, so it passes, and the
// next master start's config sweep (migrateDangerSwitches) turns the switch on as a 7-day preset — no password.
// Expected (SPEC §17.18, VM-603; SPEC §10 "Danger switches are permission presets"): "a revert never turns a danger
// switch on — not even the owner's (403 …)"; only POST /config/danger with the owner password sets a preset.
import type { DangerState, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { AuthService, type PasswordHasher } from '../../../../packages/master/src/auth/index.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { sweepConfigLayers } from '../../../../packages/master/src/config/migrate.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1'; // secret-scan: allow (fake)

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

async function call<T = Record<string, unknown>>(method: string, url: string, payload?: object) {
  const res = await app.inject({
    method: method as 'POST',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T & { error?: { code: string; message: string } } };
}
const revert = (entity: string, id: string, version: number) =>
  call('POST', '/history/revert', { entity, id, version });
const active = async () => (await call<DangerState>('GET', '/config/danger')).body.active.map((a) => a.switch);
/** What the master does in its onReady hook on every start (app.ts → sweepConfigLayers). */
const restartSweep = () => sweepConfigLayers({ repos: mdb.repos, transaction: mdb.transaction, now: Date.now });

describe('VM-1993 history revert to a pre-VM-1929 config version and the danger switches', () => {
  it('global layer: reverting to the version where allow_approvals was on must not turn it on (now or after a restart)', async () => {
    // History written by a pre-VM-1929 master: the owner turned allow_approvals on (until turned off), then off.
    mdb.repos.config.put({ controllers: { allow_approvals: true, allow_approvals_until: null } } as never);
    const onVersion = mdb.repos.config.get()!.version;
    mdb.repos.config.put({ controllers: { allow_approvals: false, allow_approvals_until: null } } as never);
    // The upgrade's start: the sweep migrates the stored layer (switch off → removed).
    restartSweep();
    expect(await active()).toEqual([]);

    const res = await revert('config', 'global', onVersion);
    // Whatever the revert answers, the next master start must not have turned a danger switch on.
    restartSweep();
    expect(await active(), `revert answered ${res.status}: ${JSON.stringify(res.body)}`).toEqual([]);
    // SPEC §17.18: such a revert is refused like one to a version with the preset marker.
    expect(res.status).toBe(403);
  });

  it('project layer: a project revert to a version with controllers.allow_all on must not turn the preset on', async () => {
    mdb.repos.projects.update(project.id, {
      config_overrides: { controllers: { allow_all: true, allow_all_until: null } } as never,
    });
    const onVersion = mdb.repos.projects.get(project.id)!.version;
    mdb.repos.projects.update(project.id, { config_overrides: {} as never });
    restartSweep();
    const before = (await call<DangerState>('GET', `/config/danger`)).body;

    const res = await revert('project', project.slug, onVersion);
    restartSweep();
    const stored = mdb.repos.projects.get(project.id)!.config_overrides as Record<string, unknown>;
    expect(
      stored.permissions_presets,
      `revert answered ${res.status}; project layer now ${JSON.stringify(stored)}; before ${JSON.stringify(before)}`,
    ).toBeUndefined();
    expect(res.status).toBe(403);
  });
});
