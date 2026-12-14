// An owner-only 403 names the refused call (task VM-1419): reason owner_only, method, path, body (secrets redacted)
// and whether a chat request can carry it, so a session's CLI offers it to the owner as an owner_action.
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { ownerOnlyDetails } from '../src/auth/owner-only-call.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let controller: string;
let runToken: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  controller = tokens.create({ scope: `controller:${project.id}` }).secret;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  });
  runToken = tokens.create({ scope: `run:${run.id}` }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens });
});
afterEach(async () => {
  await app.close();
  db.close();
});

async function call(method: string, url: string, token: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload ? { payload } : {}),
  });
  return {
    status: res.statusCode,
    body: res.json() as { error: { code: string; message: string; details?: unknown } },
  };
}

describe('owner-only 403 with the refused call (VM-1419)', () => {
  it('a controller creating a project: the exact call, offerable as an owner_action', async () => {
    const res = await call('POST', '/projects?x=1', controller, { slug: 'blog', name: 'Blog' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    // The refusal names the capability the role lacks (VM-1942).
    expect(res.body.error.message).toBe(
      'this endpoint is not available to controller tokens (owner only; needs permission projects.create)',
    );
    expect(res.body.error.details).toEqual({
      reason: 'owner_only',
      capability: 'projects.create',
      operation: 'createProject',
      method: 'POST',
      path: '/projects?x=1',
      body: { slug: 'blog', name: 'Blog' },
      owner_action: true,
      actor: `controller:${db.repos.projects.list()[0]!.id}`,
    });
  });

  it('a secret value, a refused kind and a read: not offerable, the owner page named; the value never echoed', async () => {
    const secret = await call('POST', '/secrets', controller, {
      name: 'GH',
      value: 'ghp_abcdefghijklmnopqrstuvwxyz0123',
    }); // secret-scan: allow (fake)
    expect(secret.status).toBe(403);
    expect(secret.body.error.details).toMatchObject({
      reason: 'owner_only',
      operation: 'putSecret',
      owner_action: false,
      owner_page: 'Settings › Secrets',
    });
    expect(JSON.stringify(secret.body)).not.toContain('ghp_abcdefghij');
    const read = await call('GET', '/tokens', controller);
    expect(read.body.error.details).toMatchObject({
      operation: 'listTokens',
      method: 'GET',
      path: '/tokens',
      owner_action: false,
      why: 'it only reads; ask the owner for what you need',
    });
    expect(read.body.error.details).not.toHaveProperty('body');
  });

  it('a body field with a secret key is redacted and not offerable (the owner would replay the placeholder)', () => {
    const d = ownerOnlyDetails('createProject', 'POST', '/api/v1/projects', { slug: 'x', password: 'hunter22' }); // secret-scan: allow (fake)
    expect(d).toMatchObject({
      path: '/projects',
      body: { slug: 'x', password: '[REDACTED]' },
      owner_action: false,
      why: 'its body carries a secret value; the owner enters it themselves',
      owner_page: 'the web UI',
    });
  });

  it('a run token gets the call too; a refusal of a route the owner cannot call either stays plain', async () => {
    const res = await call('POST', '/projects', runToken, { slug: 'blog', name: 'Blog' });
    expect(res.status).toBe(403);
    expect(res.body.error.details).toMatchObject({ reason: 'owner_only', operation: 'createProject' });
    // POST /runs/:id/summary is for run tokens only: no owner_only details.
    const run = db.repos.runs.list()[0]!;
    const own = await call('POST', `/runs/${run.id}/summary`, controller, { text: 'x' });
    expect(own.status).toBe(403);
    expect(own.body.error.message).toBe('this endpoint is not available to controller tokens');
    expect(own.body.error.details).toBeUndefined();
  });
});
