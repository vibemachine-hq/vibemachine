/**
 * VM-2222: `POST /history/revert` on a pipeline skips the pipeline rules of `PATCH /pipelines/:id`:
 * the global controller rewrites the owner's global pipeline (steps, secrets, enabled), and a project controller whose
 * `pipelines.edit` is denied changes its project's pipeline.
 * Expected: SPEC §17.45.6 "Global pipelines are owner-only", a project controller edits "when its permissions allow it
 * (`pipelines.edit`)"; config reverts follow the PATCH rules since VM-603/VM-2025.
 */
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let globalCtl: string;
let shopCtl: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const shop = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  owner = tokens.create({ scope: 'owner' }).secret;
  globalCtl = tokens.create({ scope: 'controller:global' }).secret;
  shopCtl = tokens.create({ scope: `controller:${shop.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  db.close();
});

const call = async (method: string, url: string, token: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
};
const yaml = (run: string) => `
name: release
steps: [{name: up, target: {http: {url: "https://app.example.com/${run}"}}}]`;
const url = (id: string) => db.repos.pipelines.get(id)!.steps[0]!.target.http!.url;

/** The owner's pipeline: version 1 calls `old`, version 2 (disabled meanwhile) calls `new`. */
async function pipeline(project?: string): Promise<string> {
  const made = await call('POST', '/pipelines', owner, { ...(project ? { project } : {}), yaml: yaml('old') });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const id = String(made.body.id);
  const steps = [{ name: 'up', target: { http: { url: 'https://app.example.com/new' } } }];
  const patched = await call('PATCH', `/pipelines/${id}`, owner, { steps, enabled: false });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return id;
}

describe('a history revert of a pipeline follows the pipeline rules', () => {
  it("the global controller cannot change the owner's global pipeline", async () => {
    const id = await pipeline();
    // Refused on the pipeline route …
    expect((await call('PATCH', `/pipelines/${id}`, globalCtl, { enabled: true })).status).toBe(403);
    // … and so a revert must be.
    const res = await call('POST', '/history/revert', globalCtl, { entity: 'pipeline', id, version: 1 });
    expect({ status: res.status, url: url(id), enabled: db.repos.pipelines.get(id)!.enabled }).toEqual({
      status: 403,
      url: 'https://app.example.com/new',
      enabled: false,
    });
  });

  it('a project controller without pipelines.edit cannot revert its project’s pipeline', async () => {
    const id = await pipeline('shop');
    const deny = { permissions: { project_controller: { pipelines: { edit: 'deny' } } } };
    const set = await call('PATCH', '/config', owner, deny);
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect((await call('PATCH', `/pipelines/${id}`, shopCtl, { enabled: true })).status).toBe(403);
    const res = await call('POST', '/history/revert', shopCtl, { entity: 'pipeline', id, version: 1 });
    expect({ status: res.status, url: url(id) }).toEqual({ status: 403, url: 'https://app.example.com/new' });
  });

  it('control: the owner reverts it', async () => {
    const id = await pipeline();
    const res = await call('POST', '/history/revert', owner, { entity: 'pipeline', id, version: 1 });
    expect({ status: res.status, url: url(id) }).toEqual({ status: 200, url: 'https://app.example.com/old' });
  });
});
