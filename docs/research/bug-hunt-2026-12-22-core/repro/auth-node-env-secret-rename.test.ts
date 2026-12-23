/**
 * VM-2222: a node env var may take its value from a vault secret (`PUT /nodes/:id/env/:name {secret}`, VM-135), but
 * node env vars are no `used_by` source of the inline secrets. Renaming the secret leaves the node with the old name:
 * no error, no entry in the answer, and every later run on that node starts without the variable.
 * Expected: SPEC §12 / API.md PATCH /secrets/:name: "every reference follows in the same transaction", or the rename is
 * refused (409 in_use) with the users that cannot follow.
 */
import type { Node, Secret } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { FakeGitProvider } from '../../../../packages/master/src/git/index.js';
import { runNodeMounts } from '../../../../packages/master/src/nodes/mounts.js';
import { SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const VALUE = 'fake-model-hub-value-0123456789'; // secret-scan: allow (fake)
let db: MasterDatabase;
let app: FastifyInstance;
let vault: SecretVault;
let owner: string;
let projectId: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 7) });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
    vault,
    git: new FakeGitProvider(),
  } as never);
  await app.ready();
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
  db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never);
});
afterEach(async () => {
  await app.close();
  db.close();
});

const api = async <T>(method: string, url: string, payload?: object) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/v1${url}`,
    headers: { authorization: `Bearer ${owner}` },
    ...(payload ? { payload } : {}),
  });
  return { status: res.statusCode, body: res.json() as T };
};
/** What a run of the project gets from the node's env, as app.ts resolves it for `secrets.request`. */
const delivered = (node: Node): Record<string, string> =>
  Object.fromEntries(
    runNodeMounts(node, { projectId, projectSlug: 'shop', mode: 'dev' }).secret_env.flatMap((e) => {
      try {
        return [[e.name, vault.reveal(e.secret, { projectId })]];
      } catch {
        return []; // app.ts logs a warning and leaves it out
      }
    }),
  );

async function setUp(): Promise<void> {
  expect((await api('POST', '/secrets', { name: 'HF_TOKEN', value: VALUE, project_ids: ['shop'] })).status).toBe(201);
  const set = await api<Node>('PUT', '/nodes/pi/env/HUB_LOGIN', { secret: 'HF_TOKEN' });
  expect(set.status).toBe(200);
  expect(delivered(set.body)).toEqual({ HUB_LOGIN: VALUE });
}

it('the secrets list names the node that uses the secret', async () => {
  await setUp();
  const list = await api<{ items: Secret[] }>('GET', '/secrets');
  expect(list.body.items.find((s) => s.name === 'HF_TOKEN')?.used_by).toEqual([
    expect.objectContaining({ label: expect.stringContaining('pi') }),
  ]);
});

it('a renamed secret still reaches runs through the node env (or the rename is refused)', async () => {
  await setUp();
  const renamed = await api('PATCH', '/secrets/HF_TOKEN', { name: 'HUGGINGFACE_TOKEN' });
  expect([200, 409]).toContain(renamed.status);
  const node = (await api<Node>('GET', '/nodes/pi')).body;
  expect(delivered(node)).toEqual({ HUB_LOGIN: VALUE });
});
