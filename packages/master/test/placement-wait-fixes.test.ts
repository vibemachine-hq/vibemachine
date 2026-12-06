// Stuck placement fixes on a real app (task VM-948): the owner answers the item's "Allow design runs on <node>" option
// over the API; the master adds the mode to the node's allowed modes and resolves the item.
import { nodeSetting, type InboxItem } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { FakeGitProvider } from '../src/git/index.js';
import { HealthItems } from '../src/inbox/health.js';
import { placementWaitItem } from '../src/scheduler/placement-wait.js';
import { memoryDb } from './db.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider(),
  });
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

it('answering "allow" adds the mode to the node and resolves the item (VM-948)', async () => {
  const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const deck = mdb.repos.nodes.create({ name: 'steamdeck', url: 'http://steamdeck', arch: 'amd64' } as never);
  mdb.repos.nodes.update(deck.id, { settings: { 'runtime.allowed_modes': ['dev', 'test', 'merge'] } } as never);
  const reason =
    'no node can take the run: steamdeck: design runs not allowed (node setting runtime.allowed_modes); master: cordoned';
  const { item } = new HealthItems({ repos: mdb.repos }).raise({
    ...placementWaitItem({
      project,
      stream: { mode: 'design' },
      reason,
      since: Date.now() - 20 * 60_000,
      nodeIds: new Map([['steamdeck', deck.id]]),
    }),
    project_id: project.id,
  });
  expect(item.options.map((o) => o.key)).toEqual([`allow:${deck.id}`]);
  const res = await app.inject({
    method: 'POST',
    url: `/api/v1/inbox/${item.id}/answer`,
    headers: { authorization: `Bearer ${owner}` },
    payload: { option: `allow:${deck.id}` },
  });
  expect(res.statusCode).toBe(200);
  let after: InboxItem | undefined;
  for (let i = 0; i < 100 && after?.status !== 'resolved'; i++) {
    await new Promise((r) => setTimeout(r, 20));
    after = mdb.repos.inbox.get(item.id);
  }
  expect(after?.status).toBe('resolved');
  expect(after?.context).toContain('Fixed: Allowed design runs on steamdeck');
  expect(nodeSetting(mdb.repos.nodes.get(deck.id)!.settings, 'runtime.allowed_modes')).toEqual([
    'dev',
    'test',
    'merge',
    'design',
  ]);
});
