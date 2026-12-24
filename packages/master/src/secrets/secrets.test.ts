import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { EventEnvelope } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freeTestPort } from '../../test/ports.js';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { EventBus } from '../events/bus.js';
import { createLogger } from '../logger.js';
import { REDACTED, Redactor } from '../redact.js';
import { startMaster, type RunningMaster } from '../server.js';
import { decodeMasterKey, loadMasterKey, MasterKeyError } from './key.js';
import { SecretVault } from './vault.js';

const VALUE = 'ghs-very-secret-value-0123456789';

let mdb: MasterDatabase;
let dir: string | undefined;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(async () => {
  mdb.close();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('master key', () => {
  it('decodes hex, base64 and base64url 32-byte keys and rejects anything else', () => {
    const key = randomBytes(32);
    expect(decodeMasterKey(key.toString('hex'))).toEqual(key);
    expect(decodeMasterKey(` ${key.toString('base64')}\n`)).toEqual(key);
    expect(decodeMasterKey(key.toString('base64url'))).toEqual(key);
    expect(decodeMasterKey('')).toBeUndefined();
    expect(decodeMasterKey('short')).toBeUndefined();
    expect(decodeMasterKey(randomBytes(16).toString('hex'))).toBeUndefined();
    expect(decodeMasterKey(randomBytes(48).toString('base64'))).toBeUndefined();
  });

  it('prefers VIBEM_MASTER_KEY, then the key file, then the data-dir key (generated once, mode 0600)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-key-'));
    const envKey = randomBytes(32);
    const fileKey = randomBytes(32);
    const keyFile = join(dir, 'docker-secret');
    await writeFile(keyFile, fileKey.toString('hex'));
    const dataDirKeyFile = join(dir, 'data', 'master.key');

    expect(await loadMasterKey({ key: envKey.toString('hex'), keyFile, dataDirKeyFile })).toEqual({
      key: envKey,
      source: 'env',
    });
    expect(await loadMasterKey({ keyFile, dataDirKeyFile })).toEqual({ key: fileKey, source: 'file' });

    const generated = await loadMasterKey({ dataDirKeyFile });
    expect(generated.source).toBe('generated');
    expect((await stat(dataDirKeyFile)).mode & 0o777).toBe(0o600);
    expect(decodeMasterKey(await readFile(dataDirKeyFile, 'utf8'))).toEqual(generated.key);
    expect(await loadMasterKey({ dataDirKeyFile })).toEqual({ key: generated.key, source: 'data-dir' });

    expect((await loadMasterKey({})).source).toBe('ephemeral');
  });

  it('fails clearly on malformed or missing keys without echoing them', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-key-'));
    await expect(loadMasterKey({ key: 'not-a-key-but-a-secret' })).rejects.toThrow(MasterKeyError);
    await expect(loadMasterKey({ key: 'not-a-key-but-a-secret' })).rejects.not.toThrow(/not-a-key/);
    await expect(loadMasterKey({ keyFile: join(dir, 'missing') })).rejects.toThrow(/ENOENT/);
    await writeFile(join(dir, 'bad.key'), 'garbage');
    await expect(loadMasterKey({ dataDirKeyFile: join(dir, 'bad.key') })).rejects.toThrow(MasterKeyError);
  });
});

describe('SecretVault', () => {
  const key = randomBytes(32);

  it('stores AES-256-GCM ciphertext, never the value, and round-trips it', () => {
    const vault = new SecretVault({ repos: mdb.repos, key });
    const meta = vault.put({ name: 'GITEA_TOKEN', value: VALUE });
    expect(meta).toMatchObject({ name: 'GITEA_TOKEN', project_ids: [] });
    expect(JSON.stringify(meta)).not.toContain(VALUE);
    const stored = mdb.repos.secrets.getValue('GITEA_TOKEN')!;
    expect(stored).toMatch(/^v1\./);
    expect(stored).not.toContain(VALUE);
    expect(stored).not.toContain(Buffer.from(VALUE).toString('base64'));
    expect(vault.reveal('GITEA_TOKEN')).toBe(VALUE);
    // Fresh IV per write.
    vault.put({ name: 'GITEA_TOKEN', value: VALUE });
    expect(mdb.repos.secrets.getValue('GITEA_TOKEN')).not.toBe(stored);
  });

  it('binds the value to its name (a copied row does not decrypt)', () => {
    const vault = new SecretVault({ repos: mdb.repos, key });
    vault.put({ name: 'A', value: VALUE });
    mdb.repos.secrets.put({ name: 'B', value_enc: mdb.repos.secrets.getValue('A')! });
    expect(() => vault.reveal('B')).toThrow(/cannot be decrypted/);
  });

  it('fails safely with a wrong key: reports unreadable names, never returns garbage', () => {
    new SecretVault({ repos: mdb.repos, key }).put({ name: 'A', value: VALUE, project_ids: [] });
    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    new SecretVault({ repos: mdb.repos, key }).put({ name: 'B', value: VALUE, project_ids: [project.id] });
    const wrong = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
    expect(wrong.loadRedactions()).toEqual({ loaded: 0, unreadable: ['A', 'B'] });
    expect(wrong.list().map((s) => s.name)).toEqual(['A', 'B']);
    let status = 0;
    try {
      wrong.reveal('A');
    } catch (err) {
      status = (err as { statusCode: number }).statusCode;
      expect(String(err)).not.toContain(VALUE);
    }
    expect(status).toBe(500);
    expect(wrong.valuesForProject(project.id)).toEqual({ values: {}, unreadable: ['B'] });
    // Corrupted rows are unreadable too.
    mdb.repos.secrets.put({ name: 'C', value_enc: 'v1.AAAA' });
    mdb.repos.secrets.put({ name: 'D', value_enc: 'plaintext' });
    const right = new SecretVault({ repos: mdb.repos, key });
    expect(right.loadRedactions()).toEqual({ loaded: 2, unreadable: ['C', 'D'] });
  });

  it('scopes secrets to projects for the runtime and keeps the scope on replace', () => {
    const a = mdb.repos.projects.create({ slug: 'a', name: 'A' });
    const b = mdb.repos.projects.create({ slug: 'b', name: 'B' });
    const vault = new SecretVault({ repos: mdb.repos, key });
    vault.put({ name: 'TOKEN_A', value: 'value-for-a-123', project_ids: [a.id, a.id] });
    vault.put({ name: 'GLOBAL', value: 'value-global-123' });
    expect(vault.list().find((s) => s.name === 'TOKEN_A')?.project_ids).toEqual([a.id]);
    expect(vault.reveal('TOKEN_A', { projectId: a.id })).toBe('value-for-a-123');
    expect(() => vault.reveal('TOKEN_A', { projectId: b.id })).toThrow(/not available/);
    expect(() => vault.reveal('GLOBAL', { projectId: a.id })).toThrow(/not available/);
    expect(() => vault.reveal('MISSING')).toThrow(/not found/);
    expect(vault.valuesForProject(a.id)).toEqual({ values: { TOKEN_A: 'value-for-a-123' }, unreadable: [] });
    expect(vault.valuesForProject(b.id).values).toEqual({});
    vault.put({ name: 'TOKEN_A', value: 'rotated-value-123' });
    expect(vault.valuesForProject(a.id).values).toEqual({ TOKEN_A: 'rotated-value-123' });
  });

  it('registers stored values with the redactor (startup, put and rotation)', () => {
    new SecretVault({ repos: mdb.repos, key }).put({ name: 'OLD', value: VALUE });
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: mdb.repos, key, redactor });
    expect(vault.loadRedactions()).toEqual({ loaded: 1, unreadable: [] });
    expect(redactor.redactString(`x ${VALUE} y`)).toBe(`x ${REDACTED} y`);
    vault.put({ name: 'NEW', value: 'another-secret-456' });
    vault.put({ name: 'OLD', value: 'rotated-secret-789' });
    expect(redactor.redactString('another-secret-456 rotated-secret-789 ' + VALUE)).toBe(
      `${REDACTED} ${REDACTED} ${REDACTED}`,
    );
  });
});

describe('event bus redaction (task 18 note from testing session 4)', () => {
  it('never stores or broadcasts a registered secret or a vbm_ token', () => {
    const redactor = new Redactor();
    const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32), redactor });
    vault.put({ name: 'S', value: VALUE });
    const bus = new EventBus({ repos: mdb.repos, redactor });
    const seen: EventEnvelope[] = [];
    bus.subscribe((e) => seen.push(e));
    const token = new TokenService({ repos: mdb.repos }).create({ scope: 'owner' }).secret;
    bus.publish({
      type: 'task.updated',
      actor: 'owner',
      summary: `oops ${VALUE} ${token}`,
      data: { note: VALUE, t: token },
    });
    bus.publish({ type: 'run.event', actor: 'system', data: { line: `echo ${VALUE}` } });
    const stored = JSON.stringify(mdb.repos.events.list({ limit: 10 }));
    for (const out of [stored, JSON.stringify(seen)]) {
      expect(out).not.toContain(VALUE);
      expect(out).not.toContain(token);
      expect(out).toContain(REDACTED);
    }
  });

  it('redacts vbm_ tokens even without a configured redactor', () => {
    const bus = new EventBus({ repos: mdb.repos });
    const token = new TokenService({ repos: mdb.repos }).create({ scope: 'owner' }).secret;
    bus.publish({ type: 'task.updated', actor: 'owner', summary: `leaked ${token}` });
    expect(JSON.stringify(mdb.repos.events.list({ limit: 10 }))).not.toContain(token);
  });
});

describe('/secrets API', () => {
  let app: FastifyInstance;
  let vault: SecretVault;
  let owner: string;
  let logs: string;

  beforeEach(async () => {
    logs = '';
    const redactor = new Redactor();
    const logger = createLogger({
      level: 'info',
      redactor,
      destination: new Writable({
        write(chunk: Buffer, _enc, cb) {
          logs += chunk.toString();
          cb();
        },
      }),
    });
    vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32), redactor });
    const tokens = new TokenService({ repos: mdb.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger, db: mdb, vault, tokens });
  });
  afterEach(() => app.close());

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, bearer = owner) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });

  it('creates, lists, replaces and deletes; the value never comes back', async () => {
    const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const created = await call('POST', '/secrets', { name: 'GITEA_TOKEN', value: VALUE, project_ids: ['alpha'] });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: 'GITEA_TOKEN', project_ids: [project.id] });
    const replaced = await call('POST', '/secrets', { name: 'GITEA_TOKEN', value: `${VALUE}-2` });
    expect(replaced.json().project_ids).toEqual([project.id]);
    const list = await call('GET', '/secrets');
    expect(list.json().items).toHaveLength(1);
    for (const res of [created, replaced, list]) expect(res.body).not.toContain(VALUE);
    expect((await call('DELETE', '/secrets/GITEA_TOKEN')).statusCode).toBe(200);
    expect((await call('DELETE', '/secrets/GITEA_TOKEN')).statusCode).toBe(404);
    expect((await call('GET', '/secrets')).json().items).toEqual([]);
  });

  it('refuses to replace or delete a project deploy key (system secret, task 345)', async () => {
    const project = mdb.repos.projects.create({ slug: 'keyed', name: 'Keyed' });
    const name = `VIBEM_DEPLOY_KEY_${project.id}`;
    vault.put({ name, value: VALUE, project_ids: [] });
    const put = await call('POST', '/secrets', { name, value: `${VALUE}-x` });
    expect(put.statusCode).toBe(409);
    expect(put.body).toContain('vibem git key rotate');
    expect((await call('DELETE', `/secrets/${name}`)).statusCode).toBe(409);
    expect(vault.reveal(name)).toBe(VALUE);
    // Any case of the reserved prefix is refused (task 355).
    expect((await call('POST', '/secrets', { name: 'vibem_deploy_key_x', value: VALUE })).statusCode).toBe(409);
    expect(mdb.repos.secrets.get('vibem_deploy_key_x')).toBeUndefined();
  });

  it("refuses to write or rename a project's webhook secret; deleting it is how it is rotated (VM-2564)", async () => {
    const project = mdb.repos.projects.create({ slug: 'hooked', name: 'Hooked' });
    const name = `VIBEM_WEBHOOK_${project.id}`;
    vault.put({ name, value: VALUE, project_ids: [] });
    const put = await call('POST', '/secrets', { name, value: `${VALUE}-x` });
    expect(put.statusCode).toBe(409);
    expect(put.body).toContain('vibem git webhooks install');
    expect((await call('PATCH', `/secrets/${name}`, { name: 'OTHER' })).statusCode).toBe(409);
    expect((await call('POST', '/secrets', { name: 'vibem_webhook_x', value: VALUE })).statusCode).toBe(409);
    expect(vault.reveal(name)).toBe(VALUE);
    expect((await call('DELETE', `/secrets/${name}`)).statusCode).toBe(200);
  });

  it('validates input without echoing the value', async () => {
    const bad = await call('POST', '/secrets', { name: 'bad name', value: VALUE });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain(VALUE);
    expect((await call('POST', '/secrets', { name: 'X', value: '' })).statusCode).toBe(400);
    const missing = await call('POST', '/secrets', { name: 'X', value: VALUE, project_ids: ['ghost'] });
    expect(missing.statusCode).toBe(404);
    expect(mdb.repos.secrets.get('X')).toBeUndefined();
  });

  it('is owner-only', async () => {
    const cg = new TokenService({ repos: mdb.repos }).create({ scope: 'controller:global' }).secret;
    expect((await call('GET', '/secrets', undefined, cg)).statusCode).toBe(403);
    expect((await call('POST', '/secrets', { name: 'X', value: VALUE }, cg)).statusCode).toBe(403);
  });

  it('replaces registered values in stored text: tasks, their history and search index, memory (task 246)', async () => {
    await call('POST', '/secrets', { name: 'PROBE_SECRET', value: VALUE });
    await call('POST', '/secrets', { name: 'SHORT', value: 'main' });
    const project = (await call('POST', '/projects', { name: 'Alpha' })).json() as { id: string };
    const task = await call('POST', `/projects/${project.id}/tasks`, {
      title: `leak ${VALUE} on main`,
      description: `token=${VALUE}`,
    });
    expect(task.statusCode).toBe(201);
    // Exact values only (≥ 8 characters): the short vault value "main" does not wipe ordinary words.
    expect(task.json()).toMatchObject({ title: `leak ${REDACTED} on main`, description: `token=${REDACTED}` });
    const mem = await call('POST', `/projects/${project.id}/memory`, { kind: 'fact', title: 'creds', body: VALUE });
    expect(mem.statusCode).toBe(201);
    expect(mem.json().body).toBe(REDACTED);
    const tables = mdb.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    const dump = tables
      .map(({ name }) => JSON.stringify(mdb.sqlite.prepare(`SELECT * FROM "${name}"`).all()))
      .join('\n');
    expect(dump).toContain('on main');
    expect(dump).not.toContain(VALUE);
    // The vault itself still takes the value (secrets routes are exempt).
    expect(vault.reveal('PROBE_SECRET')).toBe(VALUE);
  });

  it('keeps the value out of logs and the activity log', async () => {
    await call('POST', '/secrets', { name: 'GITEA_TOKEN', value: VALUE });
    app.log.info({ leaked: VALUE }, `value is ${VALUE}`);
    expect(logs).toContain('value is');
    expect(logs).not.toContain(VALUE);
    const events = mdb.repos.events.list({ limit: 10 });
    expect(events.map((e) => e.type)).toContain('secret.put');
    expect(JSON.stringify(events)).not.toContain(VALUE);
  });
});

describe('startMaster with the vault', () => {
  let master: RunningMaster | undefined;
  afterEach(async () => {
    await master?.close();
    master = undefined;
  });

  it('generates the data-dir key, reuses it, and starts with a wrong key while reporting unreadable secrets', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-vault-'));
    const vars = { VIBEM_HOST: '127.0.0.1', VIBEM_DATA_DIR: dir, VIBEM_LOG_LEVEL: 'silent' };
    let port = 0;
    /**
     * Starts the master on a free test port; another worker (or agent) can take the port between the check and the
     * bind, so EADDRINUSE retries on the next free one (task 425: flaked with EADDRINUSE 3113 in the gate).
     */
    const start = async (extra: Record<string, string> = {}, redactor?: Redactor): Promise<RunningMaster> => {
      for (let attempt = 0; ; attempt++) {
        port = await freeTestPort();
        try {
          return await startMaster(loadEnv({ ...vars, ...extra, VIBEM_PORT: String(port) }), redactor);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= 5) throw err;
        }
      }
    };
    master = await start();
    expect((await stat(join(dir, 'master.key'))).mode & 0o777).toBe(0o600);
    const token = new TokenService({ repos: master.db.repos }).create({ scope: 'owner' }).secret;
    const put = await fetch(`http://127.0.0.1:${port}/api/v1/secrets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'S', value: VALUE }),
    });
    expect(put.status).toBe(201);
    await master.close();

    const redactor = new Redactor();
    master = await start({}, redactor);
    expect(redactor.redactString(VALUE)).toBe(REDACTED);
    await master.close();

    master = await start({ VIBEM_MASTER_KEY: randomBytes(32).toString('hex') });
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/secrets`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it('refuses to start with a malformed VIBEM_MASTER_KEY', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-vault-'));
    await expect(
      startMaster(loadEnv({ VIBEM_DATA_DIR: dir, VIBEM_LOG_LEVEL: 'silent', VIBEM_MASTER_KEY: 'oops' })),
    ).rejects.toThrow(MasterKeyError);
  });
});
