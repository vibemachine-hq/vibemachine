// Run limits no node fits (task VM-117): a config patch raising `resources.limits.*` above every online node's per-run
// max is refused (422 no_node_fits, the nodes' max listed) or, with ?force=1, saved with a warning.
import type { ConfigDocument, Project } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db: mdb, tokens });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

const node = (name: string, max: { cpus: number; memory_mb: number }, status: 'ready' | 'unreachable' = 'ready') => {
  const n = mdb.repos.nodes.create({ name, arch: 'arm64' } as never);
  mdb.repos.nodes.update(n.id, { status, resources: { limits_per_run_max: max } } as never);
};

async function patch(url: string, body: object) {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    payload: body,
  });
  return { status: res.statusCode, body: res.json() as ConfigDocument & { error?: { code: string; message: string } } };
}

describe('run limits vs nodes (task VM-117)', () => {
  it('refuses limits above every online node, saves them with force and a warning, accepts what fits', async () => {
    node('pi', { cpus: 3, memory_mb: 6014 });
    node('old-box', { cpus: 8, memory_mb: 16000 }, 'unreachable'); // offline nodes do not count
    const tooBig = { resources: { limits: { cpus: 4, memory_mb: 6656 } } };
    const refused = await patch('/projects/shop/config', tooBig);
    expect([refused.status, refused.body.error?.code]).toEqual([422, 'no_node_fits']);
    expect(refused.body.error!.message).toContain('pi (max 3 CPUs, 6014 MB)');
    expect(refused.body.error!.message).toContain('cpus 4 CPUs, memory 6656 MB');
    expect(refused.body.error!.message).not.toContain('old-box');
    expect(mdb.repos.projects.get(project.id)!.config_overrides).toEqual({});

    const forced = await patch('/projects/shop/config?force=1', tooBig);
    expect(forced.status).toBe(200);
    expect(forced.body.warnings?.[0]).toMatch(/^no online node fits these run limits/);
    expect(mdb.repos.projects.get(project.id)!.config_overrides).toMatchObject(tooBig);

    const fits = await patch('/projects/shop/config', { resources: { limits: { cpus: 3, memory_mb: 6000 } } });
    expect([fits.status, fits.body.warnings]).toEqual([200, undefined]);
    // The global layer is checked too; other changes are never.
    expect((await patch('/config', { resources: { limits: { cpus: 6 } } })).body.error?.code).toBe('no_node_fits');
    expect((await patch('/config', { schedule: { quiet_hours: '22:00-07:00' } })).status).toBe(200);
  });

  it('nothing to judge without online nodes that report a max', async () => {
    expect((await patch('/projects/shop/config', { resources: { limits: { cpus: 64 } } })).status).toBe(200);
  });
});
