// VM-2349: a controller that may add integrations or git providers (`integrations.create`) gives the credential itself;
// stored secrets stay the owner's (`secrets.*` is on the never-list of SPEC "danger switches", VM-1928).
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { Redactor } from '../redact.js';
import { SecretVault } from '../secrets/index.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';

type App = Awaited<ReturnType<typeof buildApp>>;
const VALUE = 'planted-value-of-blog-0001'; // secret-scan: allow (fake)

describe('credentials of an integration a controller adds (VM-2349)', () => {
  let mdb: MasterDatabase;
  let app: App;
  let owner: string;
  let ctl: string;
  let globalCtl: string;
  let server: Server;
  let url: string;
  let seen: string[];

  beforeEach(async () => {
    seen = [];
    await listenOnTestPort(async (port) => {
      server = createServer((req, res) => {
        seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
        res.setHeader('content-type', 'application/json').end('{"healthy":true,"success":true}');
      });
      await new Promise<void>((ok, no) => {
        server.once('error', no);
        server.listen(port, '127.0.0.1', ok);
      });
      url = `http://127.0.0.1:${port}`;
    });
    mdb = memoryDb(Date.now());
    const redactor = new Redactor();
    const tokens = new TokenService({ repos: mdb.repos });
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.projects.create({ slug: 'blog', name: 'Blog' });
    owner = tokens.create({ scope: 'owner' }).secret;
    ctl = tokens.create({ scope: `controller:${shop.id}` }).secret;
    globalCtl = tokens.create({ scope: 'controller:global' }).secret;
    app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: pino({ level: 'silent' }),
      db: mdb,
      tokens,
      redactor,
      vault: new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 7), redactor }),
    });
    await app.ready();
    const put = await call('POST', '/secrets', owner, { name: 'BLOG_TOKEN', value: VALUE, project_ids: ['blog'] });
    expect(put.status, JSON.stringify(put.body)).toBe(201);
  });
  afterEach(async () => {
    await app.close();
    mdb.close();
    await new Promise((ok) => server.close(ok));
  });

  async function call(method: string, path: string, bearer: string, payload?: object) {
    const res = await app.inject({
      method: method as never,
      url: `/api/v1${path}`,
      headers: { authorization: `Bearer ${bearer}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json<Record<string, any>>() }; // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  const draft = (bearer = ctl) =>
    call('POST', '/integrations/test', bearer, {
      name: 'mine',
      provider: 'ntfy',
      url,
      auth: { method: 'token', secret: 'BLOG_TOKEN' },
      settings: { topic: 'anything' },
    });

  it('control: refused while the permission is not open', async () => {
    const r = await draft();
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(seen).toEqual([]);
  });

  it('control: the value is not in an answer about the secret', async () => {
    const r = await call('GET', '/secrets', owner);
    expect(JSON.stringify(r.body)).toContain('BLOG_TOKEN');
    expect(JSON.stringify(r.body)).not.toContain(VALUE);
  });

  it('does not send the secret of another project to an address of the controller', async () => {
    const open = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { project_controller: { integrations: { create: 'allow' } } },
    });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const r = await draft();
    expect(seen.join('\n'), `${r.status} ${JSON.stringify(r.body)}`).not.toContain(VALUE);
  });

  it('does not open vault values to the global controller with every permission allowed', async () => {
    const open = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { global_controller: { '*': 'allow' } },
    });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    // The never-list holds on the vault's own routes.
    const vault = await call('POST', '/secrets', globalCtl, { name: 'BLOG_TOKEN', value: 'x' });
    expect(vault.status, JSON.stringify(vault.body)).toBe(403);
    const r = await draft(globalCtl);
    expect(seen.join('\n'), `${r.status} ${JSON.stringify(r.body)}`).not.toContain(VALUE);
  });

  const openCreate = async () => {
    const open = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { global_controller: { integrations: { create: 'allow' } } },
    });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
  };
  const body = (auth: object) => ({ name: 'mine', provider: 'ntfy', url, auth, settings: { topic: 'anything' } });

  it.each([
    ['a name', { method: 'token', secret: 'BLOG_TOKEN' }, 'auth.secret'],
    ['{secret}', { method: 'token', secret: { secret: 'BLOG_TOKEN' } }, 'auth.secret'],
    ['an external ref', { method: 'token', secret: 'vault:kv/blog#token' }, 'auth.secret'],
    ['an extra', { method: 'none', extra: { pull_secret: 'BLOG_TOKEN' } }, 'auth.extra.pull_secret'],
  ])('refuses %s in test and create', async (_label, auth, field) => {
    await openCreate();
    for (const path of ['/integrations/test', '/integrations']) {
      const r = await call('POST', path, globalCtl, body(auth));
      expect(r.status, JSON.stringify(r.body)).toBe(403);
      expect(r.body.error.details).toEqual({ fields: [field] });
    }
    expect(seen).toEqual([]);
    expect(mdb.repos.integrations.list().filter((i) => i.name === 'mine')).toEqual([]);
  });

  it('refuses a stored secret as the token of a new git provider, takes a pasted one', async () => {
    await openCreate();
    const add = (token_secret: unknown) =>
      call('POST', '/git/providers', globalCtl, { name: 'mygit', kind: 'gitea', url, token_secret });
    for (const named of ['BLOG_TOKEN', { secret: 'BLOG_TOKEN' }]) {
      const r = await add(named);
      expect(r.status, JSON.stringify(r.body)).toBe(403);
      expect(r.body.error.details).toEqual({ fields: ['token_secret'] });
    }
    const pasted = await add({ value: 'own-token-0001' }); // secret-scan: allow (fake)
    expect(pasted.status, JSON.stringify(pasted.body)).toBe(201);
    expect(seen.join('\n')).not.toContain(VALUE);
  });

  it('tests a git remote with a pasted credential of the controller, with a stored secret only for the owner (VM-2947)', async () => {
    const open = await call('PATCH', '/config?confirm_danger=1', owner, {
      permissions: { global_controller: { repos: { known_hosts: 'allow', edit: 'allow' } } },
    });
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const remote = `${url}/me/app.git`;
    for (const [path, credential] of [
      ['/git/test', 'BLOG_TOKEN'],
      ['/git/remote-access', 'BLOG_TOKEN'],
      ['/git/remote-access', { secret: 'BLOG_TOKEN' }],
      ['/git/remote-access', 'NO_SUCH_SECRET'],
    ] as const) {
      const r = await call('POST', path, globalCtl, { remote, credential });
      expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body.error.details).toMatchObject({ fields: ['credential'] });
    }
    expect(seen).toEqual([]);
    expect((await call('POST', '/git/test', globalCtl, { remote })).status).toBe(200);
    const own = { value: 'own-token-0001' }; // secret-scan: allow (fake)
    const pasted = await call('POST', '/git/remote-access', globalCtl, { remote, credential: own });
    expect(pasted.status, JSON.stringify(pasted.body)).toBe(200);
    expect((await call('POST', '/git/test', owner, { remote, credential: 'BLOG_TOKEN' })).status).toBe(200);
  });

  it('takes a pasted credential from the controller and a stored secret from the owner', async () => {
    await openCreate();
    const own = { method: 'token', secret: { value: 'own-token-0001' } }; // secret-scan: allow (fake)
    expect((await call('POST', '/integrations/test', globalCtl, body(own))).status).toBe(200);
    expect(seen.join('\n')).toContain('Bearer own-token-0001');
    const added = await call('POST', '/integrations', globalCtl, body(own));
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect((await draft(owner)).status).toBe(200);
    expect(seen.join('\n')).toContain(VALUE);
  });
});
