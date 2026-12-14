// GET /system/storage (task VM-26): the data dir with its size for Settings › About, owner only.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MasterStorage, StorageUse } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let dir: string;
afterEach(async () => {
  await app?.close();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('GET /system/storage (VM-26)', () => {
  it('owner: data dir, size and disk; a project controller is refused', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-storage-api-'));
    writeFileSync(join(dir, 'vibemachine.bin'), Buffer.alloc(4096));
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
      logger: pino({ level: 'silent' }),
      db,
      tokens,
    });
    const get = async (token: string) => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/system/storage',
        headers: { authorization: `Bearer ${token}` },
      });
      return { status: res.statusCode, body: res.json() as MasterStorage };
    };
    const res = await get(owner);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data_dir: dir, truncated: false, error: null });
    expect(res.body.bytes).toBeGreaterThanOrEqual(4096);
    expect(res.body.disk?.total_bytes).toBeGreaterThan(0);
    expect((await get(ctl)).status).toBe(403);
    // What each Storage and retention setting governs (VM-1737), owner only too.
    const use = async (token: string) =>
      app.inject({ method: 'GET', url: '/api/v1/system/storage/use', headers: { authorization: `Bearer ${token}` } });
    const u = await use(owner);
    expect(u.statusCode).toBe(200);
    const items = (u.json() as StorageUse).items.map((i) => i.setting);
    expect(items).toEqual(
      expect.arrayContaining(['activity.retention_days', 'history.retention_days.task', 'trash.retention_days']),
    );
    expect((await use(ctl)).statusCode).toBe(403);
  });
});
