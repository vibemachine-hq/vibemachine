// Moving the vault to a new master (task VM-1481): passphrase-encrypted export and import of every secret.
import { randomBytes } from 'node:crypto';
import type { SecretsFile } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/bus.js';
import { ANSWER_KEY_SECRET } from '../push/ntfy.js';
import { SecretTransfer } from './transfer.js';
import { SecretVault } from './vault.js';

const VALUE = 'ghs-very-secret-value-0123456789';
const PASS = 'correct horse battery staple';
/** Cheap scrypt for unit tests; files of the real master use DEFAULT_SECRETS_KDF. */
const KDF = { n: 1024, r: 8, p: 1 };

interface Master {
  db: MasterDatabase;
  vault: SecretVault;
  transfer: SecretTransfer;
}

function master(): Master {
  const db = memoryDb();
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  const events = new EventBus({ repos: db.repos });
  return { db, vault, transfer: new SecretTransfer({ vault, repos: db.repos, events, kdf: KDF }) };
}

let a: Master;
let b: Master;
beforeEach(() => {
  a = master();
  b = master();
});
afterEach(() => {
  a.db.close();
  b.db.close();
});

describe('SecretTransfer', () => {
  it('exports into a file that shows nothing without the passphrase, and refuses a wrong one', async () => {
    const shop = a.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    a.vault.put({ name: 'GITEA_TOKEN', value: VALUE, project_ids: [shop.id] });
    a.vault.put({ name: 'TELEGRAM_BOT', value: 'tg-123456789-abcdefgh' });
    a.vault.put({ name: ANSWER_KEY_SECRET, value: 'generated-answer-key-0000' });
    const res = await a.transfer.export(PASS, 'owner');
    expect(res).toMatchObject({ count: 2, skipped: [ANSWER_KEY_SECRET], unreadable: [] });
    const text = JSON.stringify(res.file);
    for (const plain of [VALUE, 'tg-123456789', 'GITEA_TOKEN', 'TELEGRAM_BOT', 'shop', shop.id]) {
      expect(text).not.toContain(plain);
    }
    expect(Object.keys(res.file).sort()).toEqual(['cipher', 'created_at', 'data', 'format', 'kdf', 'version']);
    // Audited by name, never a value.
    const ev = a.db.repos.events.list({ type: 'secret.exported' } as never);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ names: ['GITEA_TOKEN', 'TELEGRAM_BOT'], count: 2 });
    expect(JSON.stringify(ev)).not.toContain(VALUE);

    await expect(
      b.transfer.import({ file: res.file, passphrase: 'wrong passphrase!!' }, 'owner'),
    ).rejects.toMatchObject({ statusCode: 400, message: 'wrong passphrase or damaged secrets file' });
    // A changed header (the KDF salt or cost) fails like a wrong passphrase: it is the AEAD's additional data.
    const tampered: SecretsFile = { ...res.file, created_at: '2020-01-01T00:00:00.000Z' };
    await expect(b.transfer.import({ file: tampered, passphrase: PASS }, 'owner')).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(b.vault.list()).toEqual([]);
  });

  it('refuses a short passphrase and crafted scrypt costs', async () => {
    await expect(a.transfer.export('short', 'owner')).rejects.toMatchObject({ statusCode: 400 });
    const { file } = await a.transfer.export(PASS, 'owner');
    const costly: SecretsFile = { ...file, kdf: { ...file.kdf, n: 2 ** 24 } };
    await expect(b.transfer.import({ file: costly, passphrase: PASS }, 'owner')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('scrypt parameters'),
    });
    const notPow2: SecretsFile = { ...file, kdf: { ...file.kdf, n: 1000 } };
    await expect(b.transfer.import({ file: notPow2, passphrase: PASS }, 'owner')).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('recreates the secrets on a fresh master with their projects matched by slug; dry run changes nothing', async () => {
    const shopA = a.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const blogA = a.db.repos.projects.create({ slug: 'blog', name: 'Blog' });
    a.vault.put({ name: 'GITEA_TOKEN', value: VALUE, project_ids: [shopA.id, blogA.id] });
    a.vault.put({ name: 'GLOBAL_ONE', value: 'global-value-12345' });
    a.vault.put({ name: 'VIBEM_DEPLOY_KEY_SHOP', value: '-----BEGIN KEY-----x', project_ids: [shopA.id] });
    const { file } = await a.transfer.export(PASS, 'owner');

    // The new master has `shop` (another id), not `blog`.
    const shopB = b.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const plan = await b.transfer.import({ file, passphrase: PASS, dry_run: true }, 'owner');
    expect(plan).toMatchObject({ dry_run: true, created: 3, replaced: 0, skipped: 0 });
    expect(plan.items.find((i) => i.name === 'GITEA_TOKEN')).toEqual({
      name: 'GITEA_TOKEN',
      action: 'create',
      projects: ['shop'],
      missing_projects: ['blog'],
    });
    expect(JSON.stringify(plan)).not.toContain(VALUE);
    expect(b.vault.list()).toEqual([]);
    expect(b.db.repos.events.list({ type: 'secret.imported' } as never)).toEqual([]);

    const done = await b.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(done).toMatchObject({ dry_run: false, created: 3 });
    expect(b.vault.reveal('GITEA_TOKEN', { projectId: shopB.id })).toBe(VALUE);
    expect(b.vault.get('GITEA_TOKEN')?.project_ids).toEqual([shopB.id]);
    expect(b.vault.get('GLOBAL_ONE')?.project_ids).toEqual([]);
    expect(b.vault.reveal('VIBEM_DEPLOY_KEY_SHOP')).toBe('-----BEGIN KEY-----x');
    const ev = b.db.repos.events.list({ type: 'secret.imported' } as never);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ created: ['GITEA_TOKEN', 'GLOBAL_ONE', 'VIBEM_DEPLOY_KEY_SHOP'] });
    expect(JSON.stringify(ev)).not.toContain(VALUE);
  });

  it('skips existing names unless replace; never imports master-generated keys', async () => {
    a.vault.put({ name: 'GITEA_TOKEN', value: VALUE });
    a.vault.put({ name: 'OTHER', value: 'other-value-123456' });
    const { file } = await a.transfer.export(PASS, 'owner');
    b.vault.put({ name: 'GITEA_TOKEN', value: 'kept-value-on-b-000' });

    const kept = await b.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(kept.items).toEqual([
      { name: 'GITEA_TOKEN', action: 'skip', reason: 'exists', projects: [], missing_projects: [] },
      { name: 'OTHER', action: 'create', projects: [], missing_projects: [] },
    ]);
    expect(b.vault.reveal('GITEA_TOKEN')).toBe('kept-value-on-b-000');

    const replaced = await b.transfer.import({ file, passphrase: PASS, replace: true }, 'owner');
    expect(replaced).toMatchObject({ created: 0, replaced: 2, skipped: 0 });
    expect(b.vault.reveal('GITEA_TOKEN')).toBe(VALUE);
  });

  it('keeps the projects of the same master by id when the slug is gone', async () => {
    const p = a.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    a.vault.put({ name: 'T', value: VALUE, project_ids: [p.id] });
    const { file } = await a.transfer.export(PASS, 'owner');
    a.vault.delete('T');
    const res = await a.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(res.items[0]).toMatchObject({ action: 'create', projects: ['shop'], missing_projects: [] });
    expect(a.vault.get('T')?.project_ids).toEqual([p.id]);
  });
});

describe('secrets export/import API (VM-1481)', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;
  let tokens: TokenService;

  beforeEach(async () => {
    db = memoryDb();
    tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db,
      vault,
      tokens,
    });
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const call = (url: string, payload: object, bearer = owner) =>
    app.inject({ method: 'POST', url: `/api/v1${url}`, headers: { authorization: `Bearer ${bearer}` }, payload });

  it('round-trips through the owner API; controllers and runs get 403', async () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect((await call('/secrets', { name: 'GITEA_TOKEN', value: VALUE, project_ids: ['shop'] })).statusCode).toBe(201);
    const exp = await call('/secrets/export', { passphrase: PASS });
    expect(exp.statusCode).toBe(200);
    expect(exp.body).not.toContain(VALUE);
    const { file } = exp.json() as { file: SecretsFile };
    expect(file.kdf).toMatchObject({ name: 'scrypt', n: 65536, r: 8, p: 2 });

    const short = await call('/secrets/export', { passphrase: 'short' });
    expect(short.statusCode).toBe(400);

    const dry = await call('/secrets/import', { file, passphrase: PASS, dry_run: true, replace: true });
    expect(dry.statusCode).toBe(200);
    expect(dry.json()).toMatchObject({
      dry_run: true,
      replaced: 1,
      items: [{ name: 'GITEA_TOKEN', projects: ['shop'] }],
    });
    const wrong = await call('/secrets/import', { file, passphrase: 'not the passphrase' });
    expect(wrong.statusCode).toBe(400);

    const run = db.repos.runs.create({
      project_id: shop.id,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    });
    for (const scope of ['controller:global', `controller:${shop.id}`, `run:${run.id}`]) {
      const t = tokens.create({ scope }).secret;
      expect((await call('/secrets/export', { passphrase: PASS }, t)).statusCode, scope).toBe(403);
      expect((await call('/secrets/import', { file, passphrase: PASS, dry_run: true }, t)).statusCode, scope).toBe(403);
    }
    expect(db.repos.events.list({ type: 'secret.exported' } as never)).toHaveLength(1);
  });
});
