// Database maintenance (task VM-461): copies before repairs, migrations, node status repair, secret scan, integrity,
// SQL (reads redacted, writes dry-run first and confirmed by the owner when a controller asks); owner and danger mode
// only, never allow_all; every action audited as `db.maintenance`.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityEvent, InboxItem, Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthService, type PasswordHasher } from '../src/auth/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { DB_MAINTENANCE_EVENT } from '../src/dbmaint/service.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

const fakeHasher: PasswordHasher = { hash: async (p) => `fake:${p}`, verify: async (h, p) => h === `fake:${p}` };
const PASSWORD = 'owner-password-1';
const LEAK = 'vbm_abcdefghijklmnopqrstuvwxyz012345';

let mdb: MasterDatabase;
let app: FastifyInstance;
let dir: string;
let owner: string;
let globalCtl: string;
let projectCtl: string;
let node: Node;

beforeEach(async () => {
  mdb = memoryDb();
  mdb.repos.owner.initialize(`fake:${PASSWORD}`);
  dir = mkdtempSync(join(tmpdir(), 'vibem-dbmaint-'));
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  node = mdb.repos.nodes.create({ name: 'deck', url: 'http://deck', arch: 'amd64' } as never);
  node = mdb.repos.nodes.update(node.id, { status: 'cordoned', cordon_reason: 'protocol_mismatch' } as never)!;
  const env = loadEnv({ VIBEM_ROLE: 'master' });
  app = await buildApp({
    env,
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    auth: new AuthService({ repos: mdb.repos, hasher: fakeHasher, trustedCidrs: env.trustedCidrs }),
    git: new FakeGitProvider(),
    dbMaintenanceDir: dir,
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call<T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  bearer = owner,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${bearer}`, ...headers },
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    body: res.json() as T & { error?: { code: string; message: string; details?: { inbox_item_id?: string } } },
  };
}
const audits = () =>
  (mdb.repos.events.list({ type: DB_MAINTENANCE_EVENT } as never) as unknown as ActivityEvent[])
    .map((e) => (e.data as { action: string }).action)
    .reverse();
const dangerOn = () =>
  call('POST', '/config/danger', { switch: 'danger_mode', on: true, password: PASSWORD, revert_after_minutes: 60 });

describe('database maintenance (VM-461)', () => {
  it('backup: a consistent copy, listed newest first, pruned to the newest 10', async () => {
    const first = await call<{ name: string; bytes: number }>('POST', '/admin/db/backup', { reason: 'test' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.name).toMatch(/^vibemachine\.db\.bak-\d{8}T\d{9}Z$/);
    expect(first.body.bytes).toBeGreaterThan(0);
    for (let i = 0; i < 11; i++) await call('POST', '/admin/db/backup', {});
    const list = await call<{ items: { name: string }[]; keep: number }>('GET', '/admin/db/backups');
    expect(list.body.keep).toBe(10);
    expect(list.body.items).toHaveLength(10);
    expect(readdirSync(dir)).toHaveLength(10);
    const names = list.body.items.map((i) => i.name);
    expect([...names].sort().reverse()).toEqual(names);
    expect(names).not.toContain(first.body.name);
    expect(audits().filter((a) => a === 'backup')).toHaveLength(12);
  });

  it('integrity and migrations: clean, nothing pending; applying refuses without pending ones', async () => {
    const integrity = await call('GET', '/admin/db/integrity');
    expect(integrity.body).toEqual({ ok: true, integrity: [], foreign_keys: [] });
    const m = await call<{ migrations: { applied: boolean }[]; pending: string[]; unknown: number }>(
      'GET',
      '/admin/db/migrations',
    );
    expect(m.body.pending).toEqual([]);
    expect(m.body.migrations.length).toBeGreaterThan(50);
    expect(m.body.migrations.every((x) => x.applied)).toBe(true);
    expect((await call('POST', '/admin/db/migrations/apply')).status).toBe(409);
  });

  it('node status: repaired after a copy with the reason; by name; unknown node 404', async () => {
    const res = await call<{ what: string; backup: { name: string } }>('POST', '/admin/db/nodes/deck/status', {
      status: 'ready',
      reason: 'stuck protocol cordon (VM-450)',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.what).toBe('node deck: status cordoned → ready (stuck protocol cordon (VM-450))');
    expect(mdb.repos.nodes.get(node.id)).toMatchObject({ status: 'ready', cordon_reason: null });
    expect(existsSync(join(dir, res.body.backup.name))).toBe(true);
    expect((await call('POST', '/admin/db/nodes/nope/status', { status: 'ready', reason: 'why not' })).status).toBe(
      404,
    );
    expect(audits()).toEqual(['backup', 'node_status']);
  });

  it('secret scan: counts per table and column, credential tables expected, never a value', async () => {
    mdb.sqlite.prepare("UPDATE projects SET description = ? WHERE slug = 'shop'").run(`token ${LEAK}`);
    const res = await call<{ findings: { table: string; column: string; rows: number; expected: boolean }[] }>(
      'POST',
      '/admin/db/scan-secrets',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.findings).toContainEqual({ table: 'projects', column: 'description', rows: 1, expected: false });
    expect(JSON.stringify(res.body)).not.toContain(LEAK);
    const events = JSON.stringify(mdb.repos.events.list({ type: DB_MAINTENANCE_EVENT } as never));
    expect(events).toContain('projects.description: 1');
    expect(events).not.toContain(LEAK);
  });

  it('SQL: reads with secrets redacted and a row limit; writes need read_only false, dry run rolls back', async () => {
    mdb.sqlite.prepare("UPDATE projects SET description = ? WHERE slug = 'shop'").run(`token ${LEAK}`);
    const read = await call<{ columns: string[]; rows: unknown[][]; truncated: boolean }>('POST', '/admin/db/sql', {
      statement: "SELECT slug, description FROM projects WHERE slug = 'shop'",
    });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.columns).toEqual(['slug', 'description']);
    expect(read.body.rows).toEqual([['shop', 'token [REDACTED]']]);
    const limited = await call<{ rows: unknown[]; truncated: boolean }>('POST', '/admin/db/sql', {
      statement: 'SELECT name FROM sqlite_master',
      limit: 2,
    });
    expect(limited.body).toMatchObject({ truncated: true });
    expect(limited.body.rows).toHaveLength(2);
    // Two statements, a syntax error, a write as a read: refused.
    expect((await call('POST', '/admin/db/sql', { statement: 'SELECT 1; SELECT 2' })).status).toBe(400);
    expect((await call('POST', '/admin/db/sql', { statement: 'SELEKT 1' })).status).toBe(400);
    const update = "UPDATE nodes SET status = 'ready' WHERE name = 'deck'";
    expect((await call('POST', '/admin/db/sql', { statement: update })).status).toBe(400);
    const dry = await call<{ changes: number; backup: null }>('POST', '/admin/db/sql', {
      statement: update,
      read_only: false,
      dry_run: true,
    });
    expect(dry.body).toMatchObject({ dry_run: true, changes: 1, backup: null });
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('cordoned');
    const real = await call<{ changes: number; backup: { name: string } }>('POST', '/admin/db/sql', {
      statement: update,
      read_only: false,
    });
    expect(real.body.changes).toBe(1);
    expect(existsSync(join(dir, real.body.backup.name))).toBe(true);
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
    expect(audits()).toEqual(['sql_read', 'sql_read', 'backup', 'sql_write']);
  });

  it('who: owner; the global controller only in danger mode; never a project controller or allow_all', async () => {
    expect((await call('GET', '/admin/db/integrity', undefined, globalCtl)).status).toBe(403);
    expect(
      (
        await call('POST', '/config/danger', {
          switch: 'allow_all',
          on: true,
          password: PASSWORD,
          revert_after_minutes: 60,
        })
      ).status,
    ).toBe(200);
    expect((await call('GET', '/admin/db/integrity', undefined, globalCtl)).status).toBe(403);
    expect((await call('GET', '/admin/db/integrity', undefined, projectCtl)).status).toBe(403);
    expect((await dangerOn()).status).toBe(200);
    expect((await call('GET', '/admin/db/integrity', undefined, globalCtl)).status).toBe(200);
    expect((await call('GET', '/admin/db/integrity', undefined, projectCtl)).status).toBe(403);
    // Credential tables stay the owner's.
    const vault = await call('POST', '/admin/db/sql', { statement: 'SELECT * FROM inbox_secrets' }, globalCtl);
    expect(vault.status).toBe(403);
    expect((await call('POST', '/admin/db/sql', { statement: 'SELECT count(*) FROM api_tokens' })).status).toBe(200);
  });

  it("a controller's SQL write waits for the owner's confirmation, which shows the statement and the dry run", async () => {
    expect((await dangerOn()).status).toBe(200);
    const body = { statement: "UPDATE nodes SET status = 'ready' WHERE name = 'deck'", read_only: false };
    // A dry run needs no confirmation.
    expect((await call('POST', '/admin/db/sql', { ...body, dry_run: true }, globalCtl)).body).toMatchObject({
      changes: 1,
    });
    // A statement that never runs is refused before the owner is asked (no confirmation item).
    const before = mdb.repos.inbox.list().length;
    const pragma = await call(
      'POST',
      '/admin/db/sql',
      { statement: 'PRAGMA foreign_keys=OFF', read_only: false },
      globalCtl,
    );
    expect(pragma.status).toBe(400);
    expect(mdb.repos.inbox.list().length).toBe(before);
    const asked = await call('POST', '/admin/db/sql', body, globalCtl);
    expect(asked.status).toBe(409);
    expect(asked.body.error?.code).toBe('confirmation_required');
    const itemId = asked.body.error!.details!.inbox_item_id!;
    const item = mdb.repos.inbox.get(itemId) as InboxItem;
    expect(item.context).toContain("UPDATE nodes SET status = 'ready' WHERE name = 'deck'");
    expect(item.context).toContain('Dry run (rolled back): 1 row would change.');
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('cordoned');
    // The controller cannot approve it itself; the owner does.
    expect((await call('POST', `/inbox/${itemId}/answer`, { option: 'approve' }, globalCtl)).status).toBe(403);
    expect((await call('POST', `/inbox/${itemId}/answer`, { option: 'approve' })).status).toBe(200);
    const done = await call<{ changes: number }>('POST', '/admin/db/sql', body, globalCtl, {
      'x-vibem-confirm': itemId,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.changes).toBe(1);
    expect(mdb.repos.nodes.get(node.id)?.status).toBe('ready');
  });
});
