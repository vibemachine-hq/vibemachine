// VM-2222: a disabled MCP server or a disabled automation whose secret is missing holds every run of the project.
// Expected: only what the project uses counts (API.md, GET /projects/:id/secret-needs: "what the project uses that this
// master lacks"). A disabled server is never rendered into a session and a disabled rule never fires, so neither needs
// its secret; switching the thing off must clear the hold.
import type { Project, ProjectSecretNeeds } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let project: Project;

async function call<T = Record<string, unknown>>(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
}
const needs = async () => (await call<ProjectSecretNeeds>('GET', `/projects/${project.id}/secret-needs`)).body;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent' }),
    db,
    tokens,
    git: Object.assign(new FakeGitProvider(), { name: 'builtin' }),
  });
  await app.ready();
  project = (await call<Project>('POST', '/projects', { name: 'Shop', key_prefix: 'SH' })).body;
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** The secret exists when the server or rule is made; the owner deletes it later. */
async function secretOnce(name: string) {
  expect((await call('POST', '/secrets', { name, value: 'shop-value-0001' })).status).toBe(201); // secret-scan: allow (fake)
}
async function dropSecret(name: string) {
  expect((await call('DELETE', `/secrets/${name}`)).status).toBe(200);
}
async function addServer(enabled: boolean) {
  await secretOnce('SHOP_MCP_TOKEN');
  const res = await call('POST', '/mcp', {
    name: 'shop-tools',
    transport: 'http',
    url: 'https://mcp.example.com/sse',
    headers: { Authorization: 'Bearer {{secret:SHOP_MCP_TOKEN}}' },
    project: project.id,
    enabled,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await dropSecret('SHOP_MCP_TOKEN');
}
async function addAutomation(enabled: boolean) {
  await secretOnce('SHOP_HOOK');
  const res = await call('POST', '/automations', {
    project: project.id,
    name: 'notify',
    enabled,
    when: { events: ['task.status'] },
    then: { kind: 'webhook', url: 'https://hooks.example.com/x', secret: 'SHOP_HOOK' },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await dropSecret('SHOP_HOOK');
}

describe('needs secrets of switched-off things', () => {
  it('control: an enabled MCP server with a missing secret holds the project', async () => {
    await addServer(true);
    expect((await needs()).missing.map((m) => m.name)).toEqual(['SHOP_MCP_TOKEN']);
  });

  it('a disabled MCP server does not hold the project', async () => {
    await addServer(false);
    expect((await needs()).missing).toEqual([]);
    const start = await call<{ error?: { code: string } }>('POST', `/projects/${project.id}/runs`, { mode: 'dev' });
    expect(start.body.error?.code).not.toBe('needs_secrets');
  });

  it('a disabled automation does not hold the project', async () => {
    await addAutomation(false);
    expect((await needs()).missing).toEqual([]);
  });
});
