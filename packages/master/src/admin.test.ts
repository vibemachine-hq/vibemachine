import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../test/db.js';
import { ADMIN_ACTOR, isAdminCommand, openAdminDb, runAdmin, type AdminIo } from './admin.js';
import { argon2idHasher } from './auth/password.js';
import { hashSecret } from './auth/service.js';
import { TokenService } from './auth/tokens.js';
import { createMasterDatabase, type MasterDatabase } from './db/index.js';

describe('vibem-master admin commands (task 264)', () => {
  let db: MasterDatabase;
  let out: string[];
  let err: string[];
  /** The command closes the database it opened; the test keeps its own handle open by stubbing `close`. */
  const deps = () => ({ openDb: () => ({ ...db, close: () => {} }) });
  const io = (stdin = ''): AdminIo => ({
    readStdin: () => Promise.resolve(stdin),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: {},
  });

  beforeEach(() => {
    db = memoryDb();
    out = [];
    err = [];
  });
  afterEach(() => db.close());

  it('recognises admin commands only', () => {
    expect(isAdminCommand('reset-password')).toBe(true);
    expect(isAdminCommand('token')).toBe(true);
    expect(isAdminCommand('--help')).toBe(true);
    expect(isAdminCommand(undefined)).toBe(false);
    expect(isAdminCommand('serve')).toBe(false);
  });

  it('reset-password replaces the hash without the old password, signs sessions out and audits', async () => {
    db.repos.owner.initialize(await argon2idHasher.hash('old-password'));
    const s = { hash: hashSecret('cookie'), expires_at: '2099-01-01T00:00:00.000Z', ip: null, user_agent: null };
    db.repos.sessions.create(s);
    expect(await runAdmin(['reset-password'], io('new-password-1\n'), deps())).toBe(0);
    const owner = db.repos.owner.get();
    expect(await argon2idHasher.verify(owner!.password_hash, 'new-password-1')).toBe(true);
    expect(await argon2idHasher.verify(owner!.password_hash, 'old-password')).toBe(false);
    expect(db.repos.sessions.findByHash(hashSecret('cookie'))).toBeUndefined();
    expect(out.join('\n')).toContain('1 browser session signed out');
    const [event] = db.repos.events.list({ type: 'auth.password_reset' });
    expect(event).toMatchObject({ actor: ADMIN_ACTOR, data: { sessions_signed_out: 1, initial: false } });
    expect(JSON.stringify(event)).not.toContain('new-password-1');
  });

  it('reset-password --keep-sessions keeps sessions; on a fresh master it sets the first password', async () => {
    const s = { hash: hashSecret('cookie'), expires_at: '2099-01-01T00:00:00.000Z', ip: null, user_agent: null };
    db.repos.sessions.create(s);
    expect(await runAdmin(['reset-password', '--keep-sessions'], io('passphrase with spaces \r\n'), deps())).toBe(0);
    expect(db.repos.sessions.findByHash(hashSecret('cookie'))).toBeDefined();
    // Only the line ending is stripped: trailing spaces are part of the password, as on /auth/login.
    expect(await argon2idHasher.verify(db.repos.owner.get()!.password_hash, 'passphrase with spaces ')).toBe(true);
    expect(db.repos.events.list({ type: 'auth.password_reset' })[0]?.data).toMatchObject({ initial: true });
  });

  it('reset-password refuses too short or empty input and changes nothing', async () => {
    expect(await runAdmin(['reset-password'], io('short\n'), deps())).toBe(64);
    expect(await runAdmin(['reset-password'], io(''), deps())).toBe(64);
    expect(db.repos.owner.get()).toBeUndefined();
    expect(err.join('\n')).toMatch(/8-1024 characters/);
  });

  it('token create prints an owner token once that the token service accepts', async () => {
    expect(await runAdmin(['token', 'create', '--name', 'vibem-host@myagent'], io(), deps())).toBe(0);
    expect(out).toHaveLength(1);
    const grant = new TokenService({ repos: db.repos }).resolve(out[0]);
    expect(grant?.grant).toEqual({ kind: 'owner' });
    expect(grant?.token.name).toBe('vibem-host@myagent');
    const [event] = db.repos.events.list({ type: 'token.created' });
    expect(event).toMatchObject({ actor: ADMIN_ACTOR, data: { name: 'vibem-host@myagent', scope: 'owner' } });
    expect(JSON.stringify(event)).not.toContain(out[0]);
  });

  it('rejects unknown commands, options and scopes with usage', async () => {
    expect(await runAdmin(['token', 'list'], io(), deps())).toBe(64);
    expect(await runAdmin(['reset-password', '--force'], io('long-enough-pw\n'), deps())).toBe(64);
    expect(await runAdmin(['token', 'create', '--scope', 'bogus'], io(), deps())).toBe(1);
    expect(db.repos.apiTokens.list()).toHaveLength(0);
    expect(await runAdmin(['--help'], io(), deps())).toBe(0);
    expect(out.join('\n')).toContain('vibem-master reset-password');
  });
});

describe('openAdminDb', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-admin-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('opens the configured database without migrating and refuses a mismatched schema', () => {
    const env = { VIBEM_DATA_DIR: dir };
    expect(() => openAdminDb(env)).toThrow(/no master database/);
    const created = createMasterDatabase({ path: join(dir, 'vibemachine.db') });
    created.close();
    const ok = openAdminDb(env);
    expect(ok.repos.owner.get()).toBeUndefined();
    // Simulate a database served by another master version: one applied migration less.
    ok.sqlite
      .prepare('DELETE FROM __drizzle_migrations WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)')
      .run();
    ok.close();
    expect(() => openAdminDb(env)).toThrow(/does not match this master/);
  });
});

describe('vibem-master invocation (task 275)', () => {
  it('no argument serves, admin commands run, anything else is an unknown command with usage', async () => {
    const { masterInvocation, unknownCommandMessage } = await import('./admin.js');
    expect(masterInvocation(undefined)).toBe('serve');
    expect(masterInvocation('reset-password')).toBe('admin');
    expect(masterInvocation('--help')).toBe('admin');
    expect(masterInvocation('reset-pasword')).toBe('unknown');
    expect(unknownCommandMessage('reset-pasword')).toMatch(/^vibem-master: unknown command "reset-pasword"\nusage/);
  });
});

describe('migrate rollback/retry without a database (VM-984)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-admin-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it.each([['rollback'], ['retry']])('%s names the missing database and creates nothing', async (sub) => {
    const err: string[] = [];
    const data = join(dir, 'data');
    const io: AdminIo = {
      readStdin: () => Promise.resolve(''),
      out: () => {},
      err: (l) => err.push(l),
      env: { VIBEM_DATA_DIR: data },
    };
    expect(await runAdmin(['migrate', sub, 'x'], io)).toBe(1);
    expect(err.join('\n')).toBe(
      `error: no master database at ${join(data, 'vibemachine.db')} (check VIBEM_DATA_DIR / VIBEM_DB_PATH)`,
    );
    expect(existsSync(data)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});
