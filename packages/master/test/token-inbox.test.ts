// Join and provisioning tokens of the global controller (task VM-437): the controller's answer carries no value; the
// token and its line sit in an owner-only inbox item. The value is searched in every answer the controller got and in
// every event; project controllers and runs stay 403.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InboxItem, InboxSecret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { NodeTls } from '../src/tls/node-tls.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let dir: string;
let owner: string;
let global: string;
let projectCtl: string;
let runToken: string;
/** Every response body the global controller got (its transcript sees nothing else of these calls). */
let seen: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-token-inbox-'));
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  global = tokens.create({ scope: 'controller:global' }).secret;
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  projectCtl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running', // a live run (VM-1277: queued runs end when the master starts)
  });
  runToken = tokens.create({ scope: `run:${run.id}` }).secret;
  const nodeTls = new NodeTls({ dir: join(dir, 'tls'), local: () => ({ dns: ['localhost'], ips: ['127.0.0.1'] }) });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    nodeTls,
  });
  seen = [];
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, url: string, token: string, payload?: object) {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${token}`, host: 'master.example.com:3100' },
    ...(payload ? { payload } : {}),
  });
  if (token === global) seen.push(res.body);
  return { status: res.statusCode, body: (res.body ? res.json() : {}) as Record<string, unknown> };
}

/** The owner's view of the item's value, and checks that it never leaked anywhere else. */
async function expectOnlyInInbox(itemId: string, values: (s: InboxSecret) => string[]): Promise<InboxSecret> {
  const secret = await call('GET', `/inbox/${itemId}/secret`, owner);
  expect(secret.status, JSON.stringify(secret.body)).toBe(200);
  const body = secret.body as unknown as InboxSecret;
  // What the controller can read of the item: the item and the list, never the value.
  const item = await call('GET', `/inbox/${itemId}`, global);
  expect(item.status).toBe(200);
  expect((item.body as unknown as InboxItem).has_owner_value).toBe(true);
  expect((await call('GET', '/inbox', global)).status).toBe(200);
  expect((await call('GET', `/inbox/${itemId}/secret`, global)).status).toBe(403);
  expect((await call('GET', `/inbox/${itemId}/secret`, projectCtl)).status).toBe(403);
  expect((await call('GET', `/inbox/${itemId}/secret`, runToken)).status).toBe(403);
  const events = JSON.stringify(db.repos.events.list({}));
  const activity = await call('GET', '/events?limit=200', owner);
  const items = JSON.stringify(db.repos.inbox.list({}));
  for (const value of values(body)) {
    expect(value.length).toBeGreaterThan(10);
    for (const text of seen) expect(text).not.toContain(value);
    expect(events).not.toContain(value);
    expect(JSON.stringify(activity.body)).not.toContain(value);
    expect(items).not.toContain(value);
  }
  return body;
}

describe('tokens of the global controller go to the owner’s inbox (task VM-437)', () => {
  it('join token: 201 without the value, the line in an owner-only item, dropped when the item closes', async () => {
    const res = await call('POST', '/nodes/tokens', global, { name: 'deck' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ name: 'deck', sent_to: 'owner_inbox' });
    expect(Object.keys(res.body).sort()).toEqual(['expires_at', 'id', 'inbox_item_id', 'name', 'sent_to']);
    const itemId = res.body.inbox_item_id as string;
    const item = db.repos.inbox.get(itemId)!;
    expect(item).toMatchObject({ project_id: null, type: 'node', status: 'open', created_by: 'controller:global' });
    // The item closes itself (and drops the value) when the token expires.
    expect(item.auto_resolve_at).toBe(res.body.expires_at);

    const secret = await expectOnlyInInbox(itemId, (s) => [s.entries[0]!.value]);
    const token = secret.entries[0]!.value;
    expect(secret.entries.map((e) => e.label)).toEqual([
      'Join token',
      'On the node',
      'Or with Docker (from a checkout of the repo)',
    ]);
    expect(secret.entries[1]!.value).toMatch(
      new RegExp(`^vibem-node join --master https://master\\.example\\.com:3100 --token ${token} --ca-sha256 sha256:`),
    );
    // The token is a real join token: it joins a node.
    expect(db.repos.apiTokens.list().some((t) => t.id === res.body.id && t.scope === 'join')).toBe(true);

    // Done → the value is gone.
    expect((await call('POST', `/inbox/${itemId}/answer`, owner, { option: 'done' })).status).toBe(200);
    expect((await call('GET', `/inbox/${itemId}/secret`, owner)).status).toBe(404);
    expect(db.repos.inbox.secret(itemId)).toBeUndefined();
    expect(db.repos.inbox.get(itemId)?.has_owner_value).toBe(false);
  });

  it('provisioning token: 201 without the value, the bootstrap line only in the owner’s item', async () => {
    const res = await call('POST', '/nodes/provision-tokens', global, { name: 'nas' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['expires_at', 'id', 'inbox_item_id', 'name', 'sent_to']);
    const secret = await expectOnlyInInbox(res.body.inbox_item_id as string, (s) => [
      /\/bootstrap\/(\S+)/.exec(s.entries[0]!.value)![1]!,
    ]);
    expect(secret.entries).toEqual([
      {
        label: 'On the new machine',
        value: expect.stringMatching(
          /^curl -fsSL http:\/\/master\.example\.com:3100\/bootstrap\/vbm_prov_\w+ \| sudo sh$/,
        ),
      },
    ]);
    // The event of the token names it, not its value (checked above), and the controller as the actor.
    const event = db.repos.events.list({}).find((e) => e.type === 'node.provision_token');
    expect(event?.actor).toBe('controller:global');
  });

  it('the owner still gets the value in the answer; project controllers and runs stay 403', async () => {
    const join = await call('POST', '/nodes/tokens', owner, {});
    expect(join.status).toBe(201);
    expect(join.body.secret).toEqual(expect.any(String));
    const prov = await call('POST', '/nodes/provision-tokens', owner, {});
    expect(prov.status).toBe(201);
    expect(prov.body.token).toEqual(expect.any(String));
    for (const token of [projectCtl, runToken]) {
      expect((await call('POST', '/nodes/tokens', token, {})).status).toBe(403);
      expect((await call('POST', '/nodes/provision-tokens', token, {})).status).toBe(403);
    }
    // No inbox item for the owner's own tokens.
    expect(db.repos.inbox.list({}).filter((i) => i.has_owner_value)).toEqual([]);
  });

  it('allow_all opens neither the value nor these routes to a project controller', async () => {
    const until = new Date(Date.now() + 3600_000).toISOString();
    const project = db.repos.projects.list()[0]!;
    db.repos.projects.update(project.id, {
      config_overrides: { controllers: { allow_all: true, allow_all_until: until } },
    });
    expect((await call('POST', '/nodes/tokens', projectCtl, {})).status).toBe(403);
    const res = await call('POST', '/nodes/tokens', global, {});
    expect((await call('GET', `/inbox/${res.body.inbox_item_id as string}/secret`, projectCtl)).status).toBe(403);
  });
});
