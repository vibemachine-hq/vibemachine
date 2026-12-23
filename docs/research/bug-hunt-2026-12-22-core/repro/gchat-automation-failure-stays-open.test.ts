/**
 * VM-2222: the failure item of an automation (or schedule) that failed, worked and failed again is reopened with the
 * title "… failed (2×)" (VM-1619). `automationFailureItems` finds the item by its title and knows only "failed" and
 * "failed (N times)", so the next success does not find it: the item stays open although the rule works again.
 * Expected: task 362 (automations/service.ts, app.ts resolveFailure): "resolved by the next success"; SPEC §17.11.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Automation } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenServerOnTestPort } from '../../../../packages/master/test/ports.js';

let db: MasterDatabase;
let app: FastifyInstance;
let dir: string;
let owner: string;
let hook: Server;
let status: number;
let rule: Automation;

const api = (method: string, url: string, payload?: unknown) =>
  app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload !== undefined ? { payload: payload as never } : {}),
  });
const failures = () => db.repos.inbox.list({ status: 'open' }).filter((i) => i.created_by === `automation:${rule.id}`);

beforeEach(async () => {
  db = memoryDb();
  dir = await mkdtemp(join(tmpdir(), 'vibem-got-it-'));
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' } as never).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master', VIBEM_DATA_DIR: dir }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
  });
  await app.ready();
  hook = createServer((_req, res) => {
    res.statusCode = status;
    res.end('');
  });
  const port = await listenServerOnTestPort(hook);
  db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const created = await api('POST', '/automations', {
    project: 'shop',
    name: 'tell the shop',
    when: { events: ['task.created'] },
    then: { kind: 'webhook', url: `http://127.0.0.1:${port}/hook` },
  });
  rule = created.json() as Automation;
});
afterEach(async () => {
  await new Promise<void>((done) => hook.close(() => done()));
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

/** A new task fires the rule; the receiver answers with `code`. */
async function fires(code: number, title: string): Promise<void> {
  status = code;
  expect((await api('POST', '/projects/shop/tasks', { title })).statusCode).toBe(201);
  await app.outbox!.idle();
}

describe('the failure item of an automation', () => {
  it('control: the first one is resolved by the next success', async () => {
    await fires(500, 'Cart page');
    expect(failures()).toHaveLength(1);
    await fires(200, 'Search box');
    expect(failures()).toHaveLength(0);
  });

  it('one that came back is resolved by the next success too', async () => {
    await fires(500, 'Cart page');
    await fires(200, 'Search box');
    await fires(500, 'Invoice as PDF');
    expect(failures()).toHaveLength(1);
    await fires(200, 'Gift cards');
    expect(failures().map((i) => i.title)).toEqual([]);
  });
});
