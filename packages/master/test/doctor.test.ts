// `/doctor` (task VM-121): the self-test over the real master — report, scopes, an inbox item for a failing check.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorState } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';

let dir: string;
let mdb: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-doctor-api-'));
  mdb = memoryDb();
  tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    nodeTls: new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) }),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (method: 'GET' | 'POST', url: string, token = owner, body?: unknown) => {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, body: res.json() as unknown };
};

describe('/doctor', () => {
  it('no report before the first run; a run checks the database, data dir, TLS, nodes and accounts', async () => {
    expect((await call('GET', '/doctor')).body).toEqual({ report: null, running: false, watched_at: null });
    const acc = mdb.repos.accounts.create({ provider: 'claude', name: 'main', kind: 'subscription', state: 'invalid' });
    const run = await call('POST', '/doctor/run', owner, {});
    expect(run.status).toBe(200);
    const { report } = run.body as DoctorState;
    const ids = report!.checks.map((c) => c.id);
    expect(ids).toEqual(
      expect.arrayContaining(['db', 'disk', 'backups', 'permissions', 'tls.ca', 'tls.server', 'outbox']),
    );
    expect(report!.checks.find((c) => c.id === 'db')).toMatchObject({ status: 'ok' });
    expect(report!.checks.find((c) => c.id === 'tls.server')).toMatchObject({ status: 'ok' });
    expect(report!.checks.find((c) => c.id === `account.${acc.id}`)).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('Log in'),
    });
    expect(report).toMatchObject({ trigger: 'manual', status: 'fail' });
    // The failing account raised an inbox item; the GET shows the stored report.
    expect(mdb.repos.inbox.list({}).some((i) => i.title === 'Self-test: Account main (claude) failed')).toBe(true);
    expect((await call('GET', '/doctor')).body).toMatchObject({ report: { finished_at: report!.finished_at } });
  });

  it('project controllers may not read or run it', async () => {
    const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = tokens.create({ scope: `controller:${project.id}` }).secret;
    expect((await call('GET', '/doctor', run)).status).toBe(403);
    expect((await call('POST', '/doctor/run', run, {})).status).toBe(403);
  });
});
