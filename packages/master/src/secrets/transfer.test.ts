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
import { DeployKeys, deployKeySecret } from '../git/ssh.js';
import { InlineSecrets } from './inline.js';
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
    const { file } = await a.transfer.export(PASS, 'owner');

    // The new master has `shop` (another id), not `blog`.
    const shopB = b.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const plan = await b.transfer.import({ file, passphrase: PASS, dry_run: true }, 'owner');
    expect(plan).toMatchObject({ dry_run: true, created: 2, replaced: 0, skipped: 0 });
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
    expect(done).toMatchObject({ dry_run: false, created: 2 });
    expect(b.vault.reveal('GITEA_TOKEN', { projectId: shopB.id })).toBe(VALUE);
    expect(b.vault.get('GITEA_TOKEN')?.project_ids).toEqual([shopB.id]);
    expect(b.vault.get('GLOBAL_ONE')?.project_ids).toEqual([]);
    const ev = b.db.repos.events.list({ type: 'secret.imported' } as never);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.data).toMatchObject({ created: ['GITEA_TOKEN', 'GLOBAL_ONE'] });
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

describe('SSH deploy keys move with their project (VM-2458)', () => {
  const project = (m: Master, slug: string) => m.db.repos.projects.create({ slug, name: slug });

  it('stores the key under the id the project has here, scoped to no project', async () => {
    const old = project(a, 'shop');
    const key = new DeployKeys(a.vault).ensure(old);
    const { file } = await a.transfer.export(PASS, 'owner');
    const shop = project(b, 'shop');
    const name = deployKeySecret(shop.id);
    const res = await b.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(res.items).toEqual([{ name, action: 'create', projects: ['shop'], missing_projects: [] }]);
    expect(b.vault.list().map((s) => [s.name, s.project_ids])).toEqual([[name, []]]);
    expect(new DeployKeys(b.vault).ensure(shop).fingerprint).toBe(key.fingerprint);
  });

  it('leaves the key out while its project is missing', async () => {
    new DeployKeys(a.vault).ensure(project(a, 'shop'));
    const { file } = await a.transfer.export(PASS, 'owner');
    const res = await b.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(res).toMatchObject({
      created: 0,
      skipped: 1,
      items: [{ action: 'skip', reason: 'missing_project', projects: [], missing_projects: ['shop'] }],
    });
    expect(b.vault.list()).toEqual([]);
    project(b, 'shop');
    expect(await b.transfer.import({ file, passphrase: PASS }, 'owner')).toMatchObject({ created: 1 });
  });

  it('a key the project has generated here is reported and replaced only on request', async () => {
    const key = new DeployKeys(a.vault).ensure(project(a, 'shop'));
    const { file } = await a.transfer.export(PASS, 'owner');
    const shop = project(b, 'shop');
    const keys = new DeployKeys(b.vault);
    const own = keys.ensure(shop);
    const kept = await b.transfer.import({ file, passphrase: PASS }, 'owner');
    expect(kept.items[0]).toMatchObject({ action: 'skip', reason: 'exists', projects: ['shop'] });
    expect(keys.ensure(shop).fingerprint).toBe(own.fingerprint);
    await b.transfer.import({ file, passphrase: PASS, replace: true }, 'owner');
    expect(keys.ensure(shop).fingerprint).toBe(key.fingerprint);
  });
});

describe('auto-created secrets stay auto-created after a move (VM-2458)', () => {
  /** A master with one field (of a `kind` row with this id) that holds a secret. */
  function withField(m: Master, kind: string, id: string) {
    const inline = new InlineSecrets(m.vault);
    const field = { secret: null as string | null };
    inline.addSource(function* () {
      if (field.secret) yield { secret: field.secret, kind, id, label: id };
    });
    const paste = (value: string) =>
      (field.secret = inline.resolve({ value }, { kind, id, suggest: 'HOOK', current: field.secret, actor: 'owner' }));
    return { inline, field, paste };
  }
  const names = (m: Master) => m.vault.list().map((s) => s.name);

  it.each([
    ['a setting, named alike on both masters', 'setting', 'gate_hooks.ci.secret', 'gate_hooks.ci.secret'],
    ['an integration, with a new id', 'integration', 'OLDID', 'NEWID'],
  ])('a new value rotates the secret of %s, and cleanup finds it once unused', async (_what, kind, idA, idB) => {
    withField(a, kind, idA).paste('first-fake-value');
    const { file } = await a.transfer.export(PASS, 'owner');
    await b.transfer.import({ file, passphrase: PASS }, 'owner');
    const there = withField(b, kind, idB);
    there.field.secret = 'HOOK'; // the settings import brings the name
    expect(there.paste('second-fake-value')).toBe('HOOK');
    expect(there.paste('third-fake-value')).toBe('HOOK');
    expect(names(b)).toEqual(['HOOK']);
    expect(b.vault.reveal('HOOK')).toBe('third-fake-value');
    expect(b.vault.get('HOOK')?.created_for).toBe(`${kind}:${idB}`);
    there.field.secret = null;
    expect(there.inline.allUnused()).toEqual(['HOOK']);
  });

  it('an import with replace keeps whose secret it is here', async () => {
    withField(a, 'integration', 'OLDID').paste('first-fake-value');
    const { file } = await a.transfer.export(PASS, 'owner');
    b.vault.put({ name: 'HOOK', value: 'hand-fake-value' });
    await b.transfer.import({ file, passphrase: PASS, replace: true }, 'owner');
    expect(b.vault.reveal('HOOK')).toBe('first-fake-value');
    expect(b.vault.get('HOOK')?.created_for).toBeNull();
  });

  it('never rotates a secret made by hand, or one that something else uses too', async () => {
    withField(a, 'integration', 'OLDID').paste('first-fake-value');
    a.vault.put({ name: 'BY_HAND', value: 'hand-fake-value' });
    const { file } = await a.transfer.export(PASS, 'owner');
    await b.transfer.import({ file, passphrase: PASS }, 'owner');
    const one = withField(b, 'integration', 'NEWID');
    one.field.secret = 'BY_HAND';
    expect(one.paste('second-fake-value')).toBe('HOOK_2');
    one.field.secret = 'HOOK';
    one.inline.addSource(() => [{ secret: 'HOOK', kind: 'integration', id: 'OTHER', label: 'other' }]);
    expect(one.paste('third-fake-value')).toBe('HOOK_3');
    expect(b.vault.reveal('HOOK')).toBe('first-fake-value');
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

  it('deletes the deploy key of a project that is not here, never one in use (VM-2458)', async () => {
    const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const del = (name: string) =>
      app.inject({ method: 'DELETE', url: `/api/v1/secrets/${name}`, headers: { authorization: `Bearer ${owner}` } });
    const shown = await app.inject({
      url: `/api/v1/projects/${shop.id}/deploy-key`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(shown.statusCode).toBe(200);
    const orphan = deployKeySecret('01JGONE0000000000000000000');
    db.repos.secrets.put({ name: orphan, value_enc: 'x' });
    expect((await del(deployKeySecret(shop.id))).statusCode).toBe(409);
    expect((await del(orphan)).statusCode).toBe(200);
    expect(db.repos.secrets.get(orphan)).toBeUndefined();
  });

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
