/**
 * VM-2222: issue sync cannot be switched on for a repo whose project takes its issues from a tracker (Jira, Plane) when
 * the project's git provider has no pull requests (the built-in git server, `none`) or the repo is a generic remote with
 * its own credential: `checkIntegration` (projects/repos.ts) asks the git provider and never looks at the tracker.
 * Expected: SPEC §17.13 "Trackers": a tracker named in `issue_sources` "replaces the repo host as the issue source of its
 * `issue_sync` repos — any repo, not only provider repos".
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../../../../packages/master/src/db/data-migrations.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let tmp: string;
let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;

const api = async (method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: (res.body ? res.json() : null) as Record<string, any> }; // eslint-disable-line
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-tracker-'));
  db = memoryDb();
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true }); // as a master start does
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: tmp }), // as installed: the built-in git server is the default
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
  const jira = await api('POST', '/integrations', {
    name: 'jira',
    provider: 'jira',
    url: 'https://example.atlassian.net',
    settings: { project: 'SHOP' },
    auth: { method: 'basic', username: 'bot@example.com', secret: { value: 'fake-jira-token-value-1' } }, // secret-scan: allow (fake)
  });
  expect(jira.status, JSON.stringify(jira.body)).toBe(201);
  const p = db.repos.projects.create({ slug: 'shop', name: 'shop' });
  db.repos.repos.create({
    project_id: p.id,
    name: 'app',
    role: 'code',
    remote: 'https://git.example.com/acme/app.git',
  });
  const role = await api('PATCH', '/projects/shop/config', { integrations: { roles: { issue_sources: ['jira'] } } });
  expect(role.status, JSON.stringify(role.body)).toBe(200);
});
afterEach(async () => {
  await app.close();
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

it('issue sync can be switched on for a repo of a project with a tracker, whatever its git provider', async () => {
  const res = await api('PATCH', '/projects/shop/repos/app', { issue_sync: true });
  expect({ status: res.status, message: res.body.error?.message }).toEqual({ status: 200, message: undefined });
});
