// Scheduler switch (task 530): `VIBEM_SCHEDULER` only seeds config `cluster.scheduler`, `VIBEM_SCHEDULER_LOCK=off`
// locks it (config explain marks the env override), `GET /scheduler` reports the effective state per project.
import type { ConfigDocument, SchedulerStatus } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase | undefined;
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  mdb?.close();
  app = undefined;
  mdb = undefined;
});

async function start(vars: Record<string, string>, db = memoryDb()) {
  mdb = db;
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', ...vars }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: new FakeGitProvider(),
  });
  const get = async <T>(url: string) => {
    const res = await app!.inject({
      method: 'GET',
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    return { status: res.statusCode, body: res.json() as T };
  };
  return { db, get };
}

describe('scheduler switch (task 530)', () => {
  it('VIBEM_SCHEDULER=0 seeds the switch off once; a stored setting wins over the env afterwards', async () => {
    const { db, get } = await start({ VIBEM_SCHEDULER: '0' });
    expect(db.repos.config.get()?.data).toEqual({ cluster: { scheduler: 'off' } });
    const status = await get<SchedulerStatus>('/scheduler');
    expect(status.status).toBe(200);
    // A test master has no running scheduler; the setting is still reported.
    expect(status.body).toMatchObject({ enabled: false, setting: 'off', locked_by: null });
    await app!.close();
    app = undefined;
    // The owner turned it on; the same env on the next start does not turn it off again.
    db.repos.config.put({ cluster: { scheduler: 'on' } } as never);
    await start({ VIBEM_SCHEDULER: '0' }, db);
    expect(db.repos.config.get()?.data).toEqual({ cluster: { scheduler: 'on' } });
  });

  it('VIBEM_SCHEDULER=1 (the default) writes nothing', async () => {
    const { db } = await start({ VIBEM_SCHEDULER: '1' });
    expect(db.repos.config.get()?.data ?? {}).toEqual({});
  });

  it('VIBEM_SCHEDULER_LOCK=off: status names the lock and config explain marks the env override', async () => {
    const { get } = await start({ VIBEM_SCHEDULER_LOCK: 'off' });
    const status = await get<SchedulerStatus>('/scheduler');
    expect(status.body).toMatchObject({ locked_by: 'VIBEM_SCHEDULER_LOCK', enabled: false });
    const doc = await get<ConfigDocument>('/config?explain=1');
    const entry = doc.body.explain!.find((e) => e.path === 'cluster.scheduler');
    expect(entry).toMatchObject({ value: 'on', env_override: { name: 'VIBEM_SCHEDULER_LOCK', value: 'off' } });
    expect(doc.body.explain!.filter((e) => e.env_override)).toHaveLength(1);
  });
});
