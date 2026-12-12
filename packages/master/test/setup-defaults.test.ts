// First-run defaults (VM-1658): POST /auth/setup stores the browser's time zone (schedule.timezone), the address the
// wizard was opened at (notifications.ui_url) and the scheduler switch (cluster.scheduler); malformed values are
// refused before the password is set.
import { resolveConfig, type ConfigOverrides } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const CODE = 'TEST-SETUP-CODE-1658';
const PASSWORD = 'correct horse battery';

let db: MasterDatabase;
let app: FastifyInstance;

beforeEach(async () => {
  db = memoryDb();
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    git: new FakeGitProvider(),
    auth: new AuthService({ repos: db.repos, transaction: db.transaction, hasher: fakeHasher, setupCode: CODE }),
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const setup = (extra: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    remoteAddress: '10.0.0.9',
    payload: { password: PASSWORD, setup_code: CODE, tools: 'none', ...extra },
  });
const effective = () => resolveConfig({ global: (db.repos.config.get()?.data ?? {}) as ConfigOverrides }).config;

describe('setup: first-run defaults (VM-1658)', () => {
  it('stores the time zone, the UI address and the scheduler switch', async () => {
    const res = await setup({ timezone: 'Europe/Lisbon', ui_url: 'http://192.0.2.10:3100', scheduler: 'off' });
    expect(res.statusCode).toBe(201);
    const c = effective();
    expect(c.schedule.timezone).toBe('Europe/Lisbon');
    expect(c.notifications.ui_url).toBe('http://192.0.2.10:3100');
    expect(c.cluster.scheduler).toBe('off');
  });

  it('without them the defaults stay (no time zone, no UI address, scheduler on)', async () => {
    // The wizard starts its switch from the master's value.
    expect((await app.inject({ method: 'GET', url: '/api/v1/auth/setup' })).json()).toMatchObject({ scheduler: 'on' });
    expect((await setup({})).statusCode).toBe(201);
    const c = effective();
    expect(c.schedule.timezone).toBeNull();
    expect(c.notifications.ui_url).toBeNull();
    expect(c.cluster.scheduler).toBe('on');
  });

  it('refuses a malformed time zone or address before the password is set', async () => {
    for (const bad of [{ timezone: 'Mars/Olympus' }, { ui_url: 'ftp://192.0.2.10' }, { ui_url: 'not a url' }]) {
      const res = await setup(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(db.repos.owner.get()).toBeUndefined();
  });
});
