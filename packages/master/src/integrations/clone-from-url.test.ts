// "Clone from this URL" (VM-3182) through the API of a real master: the clone URLs and the stored remotes of a git
// host follow the switch and the integration's URL, the credential stays on that host, and only the owner switches it.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import { applyDataMigrations, DATA_MIGRATIONS } from '../db/data-migrations.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { SecretVault } from '../secrets/index.js';

/** The API lives below a sub-path; the server believes to be at another host's root. */
const OWN = 'http://192.0.2.10:3000/git';
const MOVED = 'http://192.0.2.11:8080';
const GIVEN = 'http://forge.local:3000';
const FOREIGN = 'https://elsewhere.example.com/ann/app.git';

let db: MasterDatabase;
let app: FastifyInstance;
let tokens: TokenService;
let owner: string;
let down: boolean;
let asked: string[];

const server = (input: unknown): Promise<Response> => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  asked.push(url.origin);
  if (down) return Promise.reject(new TypeError('fetch failed'));
  const answer = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));
  if (/\/api\/v1\/repos\/ann\/app$/.test(url.pathname))
    return answer({ name: 'app', full_name: 'ann/app', owner: { login: 'ann' }, clone_url: `${GIVEN}/ann/app.git` });
  if (/\/api\/v4\/projects\/ann(%2F|\/)app$/i.test(url.pathname))
    return answer({ path: 'app', path_with_namespace: 'ann/app', http_url_to_repo: `${GIVEN}/ann/app.git` });
  if (/\/namespaces\/ann$/.test(url.pathname)) return answer({ id: 1, full_path: 'ann', kind: 'user' });
  if (/\/orgs\/ann$/.test(url.pathname)) return answer({ message: 'not found' }, 404);
  if (/\/users\/ann$/.test(url.pathname)) return answer({ login: 'ann' });
  return answer({ message: 'not found' }, 404);
};

const api = async (method: string, url: string, payload?: object, token = owner) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, text: res.body };
};

beforeEach(async () => {
  down = false;
  asked = [];
  vi.stubGlobal('fetch', server);
  db = memoryDb();
  await applyDataMigrations(db, DATA_MIGRATIONS, { ephemeral: true });
  tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault: new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9) }),
    remoteInfo: () => Promise.resolve(null),
  } as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
});

describe.each(['gitea', 'forgejo', 'gitlab'])('%s', (provider) => {
  async function setup() {
    const added = await api('POST', '/integrations', {
      name: 'forge',
      provider,
      url: OWN,
      settings: { owner: 'ann' },
      auth: { method: 'token', secret: { value: 'fake-forge-token-value-1' } }, // secret-scan: allow (fake)
    });
    expect(added.status, added.text).toBe(201);
    const p = db.repos.projects.create({ slug: 'shop', name: 'shop', git_provider: 'forge' } as never);
    const add = (name: string, remote: string, provider_access: boolean) =>
      db.repos.repos.create({ project_id: p.id, name, role: 'code', remote, provider_access }).id;
    const hosted = add('app', `${GIVEN}/ann/app.git`, true);
    const foreign = add('other', FOREIGN, false);
    const remote = (id = hosted) => db.repos.repos.get(id)!.remote;
    const set = (body: object, token?: string) => api('PATCH', '/integrations/forge', body, token);
    return { remote, foreign, set };
  }
  const on = { settings: { owner: 'ann', clone_from_url: true } };
  const off = { settings: { owner: 'ann' } };

  it('the stored remotes follow the switch and the URL, and go back', async () => {
    const t = await setup();
    const r = await t.set(on);
    expect(r.status, r.text).toBe(200);
    expect(t.remote()).toBe(`${OWN}/ann/app.git`);
    expect(t.remote(t.foreign)).toBe(FOREIGN);
    // The old address is gone: the URL can still be changed.
    down = true;
    expect((await t.set({ url: MOVED })).status).toBe(200);
    expect(t.remote()).toBe(`${MOVED}/ann/app.git`);
    down = false;
    expect((await t.set(off)).status).toBe(200);
    expect(t.remote()).toBe(`${GIVEN}/ann/app.git`);
    expect(asked).not.toContain(GIVEN);
  });

  it('the /git/providers alias leaves the URL to the integration while the clone URLs use it', async () => {
    const t = await setup();
    await t.set(on);
    const r = await api('PATCH', '/git/providers/forge', { url: MOVED });
    expect(r.status, r.text).toBe(409);
    expect(t.remote()).toBe(`${OWN}/ann/app.git`);
    await t.set(off);
    expect((await api('PATCH', '/git/providers/forge', { url: MOVED })).status).toBe(200);
  });

  it('a new remote is hosted only at the address in use', async () => {
    const t = await setup();
    await t.set(on);
    const access = async (name: string, remote: string) => {
      const r = await api('POST', '/projects/shop/repos', { name, role: 'code', remote });
      expect(r.status, r.text).toBe(201);
      return (JSON.parse(r.text) as { provider_access: boolean }).provider_access;
    };
    expect(await access('own', `${OWN}/ann/app.git`)).toBe(true);
    expect(await access('given', `${GIVEN}/ann/app.git`)).toBe(false);
  });

  it('the URL is not changed past the repos through the git providers', async () => {
    const t = await setup();
    await t.set(on);
    expect((await api('PATCH', '/git/providers/forge', { url: MOVED })).status).toBe(409);
    expect(t.remote()).toBe(`${OWN}/ann/app.git`);
  });

  it('a server that does not answer refuses the switch and changes nothing', async () => {
    const t = await setup();
    down = true;
    expect((await t.set(on)).status).toBe(503);
    expect(t.remote()).toBe(`${GIVEN}/ann/app.git`);
    expect((await api('GET', '/integrations/forge')).text).not.toContain('clone_from_url');
  });

  it('only true or false, and only from the owner whatever permissions open', async () => {
    const t = await setup();
    expect((await t.set({ settings: { owner: 'ann', clone_from_url: 'yes' } })).status).toBe(400);
    db.repos.config.put({ permissions: { global_controller: { integrations: { edit: 'allow' } } } } as never);
    const controller = tokens.create({ scope: 'controller:global' }).secret;
    const other = await t.set({ settings: { owner: 'ann', poll_seconds: 300 } }, controller);
    expect(other.status, other.text).toBe(200);
    const refused = await t.set(on, controller);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain('settings.clone_from_url');
    // Settings are replaced: one left out would be switched off.
    await t.set(on);
    expect((await t.set(off, controller)).status).toBe(403);
    await t.set(off);
    expect(t.remote()).toBe(`${GIVEN}/ann/app.git`);
  });
});
