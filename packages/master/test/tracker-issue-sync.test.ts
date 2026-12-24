/**
 * Issue sync of a project whose issues come from a tracker (SPEC §17.13 "Trackers", VM-2319): it can be switched on for
 * any repo, whatever its git provider or remote.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';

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
  await trackers(['jira']);
});
const trackers = async (issue_sources: string[]) => {
  const role = await api('PATCH', '/projects/shop/config', { integrations: { roles: { issue_sources } } });
  expect(role.status, JSON.stringify(role.body)).toBe(200);
};
afterEach(async () => {
  await app.close();
  db.close();
  await rm(tmp, { recursive: true, force: true });
});

it('issue sync can be switched on for a repo of a project with a tracker, whatever its git provider', async () => {
  const res = await api('PATCH', '/projects/shop/repos/app', { issue_sync: true });
  expect({ status: res.status, message: res.body.error?.message }).toEqual({ status: 200, message: undefined });
});

it('also for a repo with its own credential or ssh remote, and when the repo is added', async () => {
  const body = { name: 'lib', role: 'code', remote: 'ssh://git@git.example.com/acme/lib.git', issue_sync: true };
  const res = await api('POST', '/projects/shop/repos', body);
  expect({ status: res.status, sync: res.body.issue_sync }).toEqual({ status: 201, sync: true });
});

it('the pull request mode still needs the git provider', async () => {
  const res = await api('PATCH', '/projects/shop/repos/app', { integration: 'pull_request', issue_sync: true });
  expect(res.status).toBe(400);
  expect(res.body.error.message).toMatch(/integration pull_request needs a git provider with pull requests/);
});

it('without a usable tracker the git provider decides as before', async () => {
  expect((await api('GET', '/projects/shop/integrations')).body.issue_tracker).toMatchObject({ name: 'jira' });
  expect((await api('PATCH', '/integrations/jira', { enabled: false })).status).toBe(200);
  expect((await api('GET', '/projects/shop/integrations')).body.issue_tracker).toBeNull();
  const refused = await api('PATCH', '/projects/shop/repos/app', { issue_sync: true });
  expect(refused.body.error.message).toMatch(/issue_sync needs a git provider with pull requests/);
  await trackers([]);
  expect((await api('PATCH', '/projects/shop/repos/app', { issue_sync: true })).status).toBe(400);
});

it('an import keeps issue sync on a kept repo while the role names a usable tracker, and the dry run agrees (VM-2873)', async () => {
  expect((await api('PATCH', '/projects/shop/repos/app', { issue_sync: true })).status).toBe(200);
  const archive = (await api('GET', '/projects/shop/export')).body;
  const off = 'repo app: issue sync is off here';
  let n = 0;
  const imported = async () => {
    const name = `Copy ${++n}`;
    const dry = await api('POST', '/projects/import', { archive, name, dry_run: true });
    const real = await api('POST', '/projects/import', { archive, name });
    expect([dry.status, real.status], JSON.stringify([dry.body, real.body])).toEqual([201, 201]);
    const told = (r: typeof dry) => (r.body.notes as string[]).some((t) => t.startsWith(off));
    const sync = db.repos.repos.getByName(real.body.project.id as string, 'app')!.issue_sync;
    return { sync, dry: told(dry), real: told(real) };
  };
  expect(await imported()).toEqual({ sync: true, dry: false, real: false });
  // A tracker of other projects only, or one switched off, is none for the new project.
  const lost = { sync: false, dry: true, real: true };
  const shop = db.repos.projects.getBySlug('shop')!.id;
  expect((await api('PATCH', '/integrations/jira', { allowed_projects: [shop] })).status).toBe(200);
  expect(await imported()).toEqual(lost);
  expect((await api('PATCH', '/integrations/jira', { allowed_projects: [], enabled: false })).status).toBe(200);
  expect(await imported()).toEqual(lost);
});
