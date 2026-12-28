// The default git provider and the global `repo_host` role (VM-3100): clearing the role, or reverting the config to a
// version from before it was set, once left new projects without a repo host (`none`), so a folder import was refused.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigDocument, FolderImportResult } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../src/db/data-migrations.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { zip } from './folder-archives.js';

const EXPLICIT_NULL = { $null: true };
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

let app: FastifyInstance;
let db: MasterDatabase;
let dir: string;
let token: string;

/** A master started for the first time on a database that already holds a project (as the e2e seed leaves it). */
async function start(env: Record<string, string> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'vibem-default-git-'));
  db = memoryDb();
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  const tokens = new TokenService({ repos: db.repos });
  token = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir, ...env }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  await app.ready();
  await tick();
}
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  await tick();
  return res;
}
const ok = async (...args: Parameters<typeof api>) => {
  const res = await api(...args);
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res;
};
const setRole = (value: unknown) => ok('PATCH', '/config', { integrations: { roles: { repo_host: value } } });
const defaultProvider = () => db.repos.gitProviders.list().find((p) => p.is_default)?.name;
const storedRole = async () =>
  (
    (await ok('GET', '/config')).json() as ConfigDocument & {
      data: { integrations?: { roles?: { repo_host?: unknown } } };
    }
  ).data.integrations?.roles?.repo_host;
const addGitea = () =>
  ok('POST', '/git/providers', {
    name: 'lab',
    kind: 'gitea',
    url: 'https://lab.example.com',
    token_secret: { value: 'fake-lab-token-0123456789' }, // secret-scan: allow (fake)
  });

describe('the default git provider and the global repo_host role', () => {
  it('a first start and an unrelated config change keep the built-in git server', async () => {
    await start();
    expect([defaultProvider(), await storedRole()]).toEqual(['builtin', 'builtin']);
    await ok('PATCH', '/config', { schedule: { timezone: 'Asia/Tokyo' } });
    expect([defaultProvider(), await storedRole()]).toEqual(['builtin', 'builtin']);
  });

  it.each([
    ['an explicit null (the switch on an integration card)', EXPLICIT_NULL],
    ['a reset', null],
  ])('%s goes back to the built-in git server, not to none', async (_name, cleared) => {
    await start();
    await addGitea();
    // Cleared right away, and after another provider held the role.
    await setRole(cleared);
    expect([defaultProvider(), await storedRole()]).toEqual(['builtin', 'builtin']);
    await setRole('lab');
    expect(defaultProvider()).toBe('lab');
    await setRole(cleared);
    expect([defaultProvider(), await storedRole()]).toEqual(['builtin', 'builtin']);
  });

  it('a revert to a config version without the role keeps the built-in git server', async () => {
    await start();
    // The data migration writes the first version before the providers exist: its role is null.
    const versions = (await ok('GET', '/history?entity=config&id=global&limit=50')).json() as {
      items: { version: number; data: object }[];
    };
    const first = versions.items.at(-1)!;
    expect(first.data).toMatchObject({ data: { integrations: { roles: { repo_host: null } } } });
    await ok('POST', '/history/revert', { entity: 'config', id: 'global', version: first.version });
    expect([defaultProvider(), await storedRole()]).toEqual(['builtin', 'builtin']);
  });

  it('an owner who chose none keeps it; the import and its dry run refuse with the same reason', async () => {
    await start();
    await ok('POST', '/git/providers/none/default');
    await ok('PATCH', '/config', { schedule: { timezone: 'Asia/Tokyo' } });
    expect([defaultProvider(), await storedRole()]).toEqual(['none', null]);

    const upload = (query: string) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/projects/import-folder?${query}`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
        payload: zip([{ path: 'TV/README.md', data: '# TV' }]),
      });
    const message = 'the git provider none hosts no repos: there is nowhere to put the files';
    for (const query of ['', 'dry_run=true']) {
      const res = await upload(query);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toBe(message);
    }
    // Another provider named for this import is checked instead of the default.
    const named = await upload('dry_run=true&git_provider=builtin');
    expect(named.statusCode, named.body).toBe(201);
    expect(named.json() as FolderImportResult).toMatchObject({ dry_run: true, files: 1 });
  });

  it.each(['forgejo', 'bitbucket'])(
    'a %s integration cannot take the role, the default stays (VM-3101)',
    async (provider) => {
      await start();
      await addGitea();
      await ok('POST', '/git/providers/lab/default');
      await ok('POST', '/integrations', {
        name: 'other',
        provider,
        kinds: ['git'],
        ...(provider === 'forgejo' ? { url: 'https://forgejo.example.com' } : {}),
        auth: { method: 'token', secret: { value: 'fake-other-token-0123456789' } }, // secret-scan: allow (fake)
      });
      const refused = await api('PATCH', '/config', { integrations: { roles: { repo_host: 'other' } } });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error).toMatchObject({
        message: expect.stringContaining('cannot host the repos of new projects yet'),
        details: { reason: 'not_allowed' },
      });
      expect([defaultProvider(), await storedRole()]).toEqual(['lab', 'lab']);

      // Stored by a master from before the refusal: the role names the default again and an unrelated write is let through.
      const data = db.repos.config.get()!.data as { integrations: { roles: object } };
      db.repos.config.put({
        ...data,
        integrations: { ...data.integrations, roles: { ...data.integrations.roles, repo_host: 'other' } },
      } as never);
      await ok('PATCH', '/config', { schedule: { timezone: 'Asia/Tokyo' } });
      expect([defaultProvider(), await storedRole()]).toEqual(['lab', 'lab']);
    },
  );

  it('a master set up without a git server goes back to none', async () => {
    await start({ VIBEM_GIT_PROVIDER: 'none' });
    expect(defaultProvider()).toBe('none');
    await setRole('builtin');
    expect(defaultProvider()).toBe('builtin');
    await setRole(EXPLICIT_NULL);
    expect([defaultProvider(), await storedRole()]).toEqual(['none', null]);
  });
});
