// "Needs secrets" (task VM-1517): a project imported onto a master without its secrets is held — the API and an inbox
// item name what is missing and where, manual starts answer 409 `needs_secrets`, the scheduler skips it — until the
// secrets exist; then everything clears by itself. Deleting a used secret holds it again.
import type { InboxItem, Project, ProjectArchive, ProjectImportResult, ProjectSecretNeeds } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { memoryDb } from './db.js';

interface Master {
  db: MasterDatabase;
  app: FastifyInstance;
  call: <T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'DELETE' | 'PATCH',
    url: string,
    payload?: object,
  ) => Promise<{ status: number; body: T }>;
}

async function master(): Promise<Master> {
  const db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    git: Object.assign(new FakeGitProvider(), { name: 'builtin' }),
  });
  await app.ready();
  const call: Master['call'] = async (method, url, payload) => {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${owner}` },
      ...(payload ? { payload } : {}),
    });
    return { status: res.statusCode, body: res.json() };
  };
  return { db, app, call };
}

let src: Master;
let dst: Master;
beforeEach(async () => {
  src = await master();
  dst = await master();
});
afterEach(async () => {
  for (const m of [src, dst]) {
    await m.app.close();
    m.db.close();
  }
});

const openItems = (m: Master, projectId: string) =>
  m.db.repos.inbox
    .list({ project_id: projectId } as never)
    .filter((i: InboxItem) => i.dedup_key?.startsWith('needs-secrets:') && i.status !== 'resolved');

describe('needs secrets (VM-1517)', () => {
  it('holds an imported project until its secrets exist, then clears by itself', async () => {
    expect((await src.call('POST', '/secrets', { name: 'LIB_TOKEN', value: 'lib-token-value-0001' })).status).toBe(201);
    const p = (await src.call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
    const repo = await src.call('POST', `/projects/${p.id}/repos`, {
      name: 'lib',
      role: 'code',
      remote: 'https://code.example.com/o/lib.git',
      credential: 'LIB_TOKEN',
    });
    expect(repo.status).toBe(201);
    const archive = (await src.call<ProjectArchive>('GET', '/projects/shop/export')).body;

    const imp = await dst.call<ProjectImportResult>('POST', '/projects/import', { archive });
    expect(imp.status).toBe(201);
    const project = imp.body.project!;
    expect(imp.body.missing_secrets).toEqual(['LIB_TOKEN']);
    // The credential name stays on the repo: the project needs it.
    expect(dst.db.repos.repos.getByName(project.id, 'lib')!.credential).toBe('LIB_TOKEN');

    const needs = await dst.call<ProjectSecretNeeds>('GET', `/projects/${project.id}/secret-needs`);
    expect(needs.body.missing).toEqual([{ name: 'LIB_TOKEN', kind: 'secret', where: ['repo lib'] }]);
    expect(needs.body.hold).toMatch(/^project shop needs secrets: LIB_TOKEN \(repo lib\)/);
    const items = openItems(dst, project.id);
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe('Shop needs secrets: LIB_TOKEN');
    expect(items[0]!.context).toContain('- LIB_TOKEN: repo lib');
    expect(items[0]!.context).toContain('`vibem secret set <NAME>`'); // by name, no project scope (VM-2567)

    // A manual start is refused with that reason (the project arrives paused: resume it first).
    expect((await dst.call('POST', `/projects/${project.id}/resume`)).status).toBe(200);
    const start = await dst.call<{ error: { code: string; message: string } }>('POST', `/projects/${project.id}/runs`, {
      mode: 'dev',
    });
    expect(start.status).toBe(409);
    expect(start.body.error.code).toBe('needs_secrets');
    expect(start.body.error.message).toContain('LIB_TOKEN (repo lib)');
    // The scheduler skips it too (scheduler/service.test.ts).

    // Adding the secret clears the hold and resolves the item.
    expect((await dst.call('POST', '/secrets', { name: 'LIB_TOKEN', value: 'lib-token-value-0001' })).status).toBe(201);
    const after = await dst.call<ProjectSecretNeeds>('GET', `/projects/${project.id}/secret-needs`);
    expect(after.body).toEqual({ missing: [], hold: null });
    expect(openItems(dst, project.id)).toEqual([]);
    const again = await dst.call<{ error?: { code: string } }>('POST', `/projects/${project.id}/runs`, { mode: 'dev' });
    expect(again.body.error?.code).not.toBe('needs_secrets');

    // Deleting a used secret holds it again.
    expect((await dst.call('DELETE', '/secrets/LIB_TOKEN')).status).toBe(200);
    expect((await dst.call<ProjectSecretNeeds>('GET', `/projects/${project.id}/secret-needs`)).body.missing).toEqual([
      { name: 'LIB_TOKEN', kind: 'secret', where: ['repo lib'] },
    ]);
    expect(openItems(dst, project.id)).toHaveLength(1);
  });

  // VM-2438: only what the project uses holds it.
  const secret = async (name: string) =>
    expect((await dst.call('POST', '/secrets', { name, value: 'shop-value-0001' })).status).toBe(201); // secret-scan: allow (fake)
  const dropSecret = async (name: string) => expect((await dst.call('DELETE', `/secrets/${name}`)).status).toBe(200);
  const newProject = async (name: string, key_prefix: string) =>
    (await dst.call<Project>('POST', '/projects', { name, key_prefix })).body;
  const missingOf = async (p: Project) =>
    (await dst.call<ProjectSecretNeeds>('GET', `/projects/${p.id}/secret-needs`)).body.missing;
  const startError = async (p: Project) =>
    (await dst.call<{ error?: { code: string } }>('POST', `/projects/${p.id}/runs`, { mode: 'dev' })).body.error?.code;
  const webhook = async (project?: Project) => {
    const res = await dst.call<{ id: string }>('POST', '/automations', {
      ...(project ? { project: project.id } : {}),
      name: 'notify',
      when: { events: ['milestone.done'] },
      then: { kind: 'webhook', url: 'https://hooks.example.com/x', secret: 'SHOP_HOOK' },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id;
  };

  it('switching off the MCP server or automation that misses its secret clears the hold (VM-2438)', async () => {
    const p = await newProject('Shop', 'SH');
    await secret('SHOP_MCP_TOKEN');
    await secret('SHOP_HOOK');
    const server = await dst.call('POST', '/mcp', {
      name: 'shop-tools',
      transport: 'http',
      url: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer {{secret:SHOP_MCP_TOKEN}}' },
      project: p.id,
    });
    expect(server.status, JSON.stringify(server.body)).toBe(200);
    const rule = await webhook(p);
    await dropSecret('SHOP_MCP_TOKEN');
    await dropSecret('SHOP_HOOK');
    expect(await missingOf(p)).toEqual([
      { name: 'SHOP_HOOK', kind: 'secret', where: ['automation notify'] },
      { name: 'SHOP_MCP_TOKEN', kind: 'secret', where: ['MCP server shop-tools'] },
    ]);
    expect(await startError(p)).toBe('needs_secrets');

    expect((await dst.call('PATCH', `/automations/${rule}`, { enabled: false })).status).toBe(200);
    expect(openItems(dst, p.id).map((i) => i.title)).toEqual(['Shop needs secrets: SHOP_MCP_TOKEN']);
    expect((await dst.call('PATCH', '/mcp/shop-tools', { enabled: false })).status).toBe(200);
    expect(await missingOf(p)).toEqual([]);
    expect(openItems(dst, p.id)).toEqual([]);
    expect(await startError(p)).not.toBe('needs_secrets');

    // Switching it on again, or naming another missing secret, still needs the secret.
    const patch = async (body: object) =>
      (await dst.call<{ error?: { message: string } }>('PATCH', '/mcp/shop-tools', body)).body.error?.message;
    expect(await patch({ enabled: true })).toContain('SHOP_MCP_TOKEN');
    expect(await patch({ headers: { Authorization: 'Bearer {{secret:OTHER_TOKEN}}' } })).toContain('OTHER_TOKEN');
    await secret('SHOP_MCP_TOKEN');
    expect(await patch({ enabled: true })).toBeUndefined();
    await dropSecret('SHOP_MCP_TOKEN');
    expect(openItems(dst, p.id).map((i) => i.title)).toEqual(['Shop needs secrets: SHOP_MCP_TOKEN']);
  });

  it('a global automation without its secret holds no project; a project rule only its own (VM-2438)', async () => {
    const [shop, blog] = [await newProject('Shop', 'SH'), await newProject('Blog', 'BL')];
    await secret('SHOP_HOOK');
    await webhook();
    await dropSecret('SHOP_HOOK');
    expect([await startError(shop), await startError(blog)]).not.toContain('needs_secrets');
    expect([...openItems(dst, shop.id), ...openItems(dst, blog.id)]).toEqual([]);

    await secret('SHOP_HOOK');
    await webhook(shop);
    await dropSecret('SHOP_HOOK');
    expect(await startError(shop)).toBe('needs_secrets');
    expect(await startError(blog)).not.toBe('needs_secrets');
  });

  it('a project with everything in place is not held', async () => {
    const p = (await dst.call<Project>('POST', '/projects', { name: 'Plain', key_prefix: 'PL' })).body;
    expect((await dst.call<ProjectSecretNeeds>('GET', `/projects/${p.id}/secret-needs`)).body).toEqual({
      missing: [],
      hold: null,
    });
    expect(openItems(dst, p.id)).toEqual([]);
  });
});
