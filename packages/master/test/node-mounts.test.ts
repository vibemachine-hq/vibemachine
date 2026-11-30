// Node mounts and env over the API (task VM-135): forbidden sources and reserved targets/names → 400, overlapping
// targets → 409, rw from a controller needs the owner's confirmation (409 → inbox approval → the same call), owners
// add rw directly, controllers without the global scope cannot change nodes.
import type { InboxItem, Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let projectCtl: string;
let node: Node;
const DATA = '/srv/vibem-master-data';

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: DATA, VIBEM_DB_PATH: ':memory:' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  });
  node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

type Res = Node & { error?: { code: string; message: string; details?: { inbox_item_id?: string } } };
async function call(
  method: 'POST' | 'PUT' | 'DELETE' | 'GET',
  url: string,
  body?: object,
  token = owner,
  confirm?: string,
) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...(confirm ? { 'x-vibem-confirm': confirm } : {}) },
    ...(body ? { payload: body } : {}),
  });
  return { status: res.statusCode, body: res.json() as Res };
}
const mount = (body: object, token = owner, confirm?: string) =>
  call('POST', `/nodes/${node.id}/mounts`, body, token, confirm);

describe('node mounts API (task VM-135)', () => {
  it.each([
    ['/', /whole system tree/],
    ['/etc', /never mounted/],
    ['/proc', /never mounted/],
    ['/sys/fs', /never mounted/],
    ['/var/run/docker.sock', /never mounted/],
    ['/home/pi', /whole home dir/],
    ['/home/pi/.claude', /hard rule 5/],
    ['/root/.codex', /hard rule 5/],
    ['/var/lib/vibemachine/node/accounts', /never mounted/],
    [`${DATA}/vibemachine.db`, /never mounted/],
    ['/srv', /contains \/srv\/vibem-master-data/],
    ['relative/path', /absolute/],
  ])('refuses source %s with 400', async (source, msg) => {
    const r = await mount({ source, target: '/data/x' });
    expect(r.status).toBe(400);
    expect(r.body.error!.message).toMatch(msg);
  });

  it('refuses reserved targets and overlapping ones', async () => {
    expect((await mount({ source: '/srv/models', target: '/vibem/cache' })).status).toBe(400);
    expect((await mount({ source: '/srv/models', target: '/etc/models' })).status).toBe(400);
    expect((await mount({ source: '/srv/models' })).status).toBe(201);
    const clash = await mount({ source: '/mnt/nas', target: '/srv/models/nas' });
    expect([clash.status, clash.body.error!.message]).toEqual([
      409,
      'target /srv/models/nas overlaps mount m1 (/srv/models)',
    ]);
  });

  it('owners add rw directly; a controller asks the owner first, then repeats the call', async () => {
    expect((await mount({ source: '/mnt/out', target: '/data/out', mode: 'rw' })).body.mounts![0]!.mode).toBe('rw');
    // ro from the global controller: no confirmation.
    const ro = await mount({ source: '/srv/models', scope: { modes: ['dev'] } }, globalCtl);
    expect(ro.status).toBe(201);
    // A project controller cannot change nodes at all.
    expect((await mount({ source: '/srv/a' }, projectCtl)).status).toBe(403);

    const body = { source: '/mnt/scratch', target: '/data/scratch', mode: 'rw' };
    const first = await mount(body, globalCtl);
    expect([first.status, first.body.error!.code]).toEqual([409, 'confirmation_required']);
    const id = first.body.error!.details!.inbox_item_id!;
    expect((db.repos.inbox.get(id) as InboxItem).title).toMatch(/^Confirm: Add an automatic mount/);
    expect(db.repos.nodes.get(node.id)!.mounts!.map((m) => m.target)).not.toContain('/data/scratch');
    expect((await call('POST', `/inbox/${id}/answer`, { option: 'approve' })).status).toBe(200);
    const done = await mount(body, globalCtl, id);
    expect(done.status).toBe(201);
    expect(done.body.mounts!.find((m) => m.target === '/data/scratch')).toMatchObject({ mode: 'rw', required: false });
  });

  it('env: values and secret refs, reserved names refused, removal; GET /nodes/:id shows them', async () => {
    expect((await call('PUT', `/nodes/${node.id}/env/HF_HOME`, { value: '/srv/models' })).status).toBe(200);
    const s = await call('PUT', `/nodes/${node.id}/env/HF_TOKEN`, {
      secret: 'HUB_TOKEN',
      scope: { projects: ['shop'] },
    });
    expect(s.body.env).toEqual([
      { name: 'HF_HOME', value: '/srv/models', scope: {} },
      { name: 'HF_TOKEN', secret: 'HUB_TOKEN', scope: { projects: ['shop'] } },
    ]);
    for (const name of ['PATH', 'VIBEM_TOKEN', 'ANTHROPIC_API_KEY', 'CODEX_HOME']) {
      expect((await call('PUT', `/nodes/${node.id}/env/${name}`, { value: 'x' })).status, name).toBe(400);
    }
    expect((await call('PUT', `/nodes/${node.id}/env/X`, { value: 'a', secret: 'B' })).status).toBe(400);
    expect((await call('DELETE', `/nodes/${node.id}/env/HF_HOME`)).body.env!.map((e) => e.name)).toEqual(['HF_TOKEN']);
    expect((await call('DELETE', `/nodes/${node.id}/env/NOPE`)).status).toBe(404);
    expect((await call('GET', `/nodes/${node.id}`)).body.env).toHaveLength(1);
  });
});
