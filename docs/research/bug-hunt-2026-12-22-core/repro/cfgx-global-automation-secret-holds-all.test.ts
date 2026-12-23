// VM-2222: a global automation whose webhook secret is missing holds the runs of every project on the master
// ("needs secrets"), with one inbox card per project. automations.list({project_id}) also returns the global rules, and
// ProjectSecretNeeds takes them for the project's own.
// Expected: API.md GET /projects/:id/secret-needs and SPEC "Needs secrets" (VM-1517): "its MCP servers and automations".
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

const projectOf = async (name: string, key: string) =>
  (await call<Project>('POST', '/projects', { name, key_prefix: key })).body;
const startOf = async (p: Project) =>
  (await call<{ error?: { code: string } }>('POST', `/projects/${p.id}/runs`, { mode: 'dev' })).body.error?.code;

/** A webhook automation whose signing secret is deleted later. */
async function webhook(scope: { project?: string }) {
  const name = 'CHAT_HOOK';
  expect((await call('POST', '/secrets', { name, value: 'chat-value-0001' })).status).toBe(201); // secret-scan: allow (fake)
  const res = await call('POST', '/automations', {
    ...scope,
    name: 'notify chat',
    when: { events: ['milestone.done'] },
    then: { kind: 'webhook', url: 'https://hooks.example.com/x', secret: name },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect((await call('DELETE', `/secrets/${name}`)).status).toBe(200);
}

describe('the missing secret of an automation', () => {
  it('control: a rule of one project holds that project only', async () => {
    const other = await projectOf('Blog', 'BL');
    await webhook({ project: project.id });
    expect((await needs()).missing.map((m) => m.name)).toEqual(['CHAT_HOOK']);
    expect(await startOf(project)).toBe('needs_secrets');
    expect(await startOf(other)).not.toBe('needs_secrets');
  });

  it('a global rule does not hold the projects', async () => {
    const other = await projectOf('Blog', 'BL');
    await webhook({});
    expect([await startOf(project), await startOf(other)]).not.toContain('needs_secrets');
    const cards = db.repos.inbox.list({ status: 'open' }).filter((i) => i.dedup_key?.startsWith('needs-secrets:'));
    expect(cards.map((c) => c.title)).toEqual([]);
  });
});
