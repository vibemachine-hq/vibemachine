// VM-2222: `vibem node set <node> --taint <taint>` sends PATCH /nodes/:id {taints}, which takes any string. A taint
// without an effect or with a misspelt one is stored and shown, but placement skips it (parseTaint gives null), so the
// node the owner reserved still gets every run. The same value as `settings: {taints}` (`--set taints=…`, the UI) is
// refused. Expected: SPEC §4.7.0 and API.md PATCH /nodes/:id: values are checked against the catalog, 400 otherwise.
import type { Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { parseTaint } from '../../../../packages/master/src/runs/placement.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let node: Node;
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: createLogger({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'board', arch: 'arm64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const patch = async (payload: object) =>
  (
    await app.inject({
      method: 'PATCH',
      url: `/api/v1/nodes/${node.id}`,
      headers: { authorization: `Bearer ${owner}` },
      payload,
    })
  ).statusCode;
/** The taints placement takes into account. */
const effective = () => db.repos.nodes.get(node.id)!.taints.filter((t) => parseTaint(t) !== null);

// Kubernetes spells effects like this; the last one has no effect at all.
const WRONG = ['dedicated=ci:noschedule', 'dedicated=ci'];

describe('taints of a node', () => {
  it('control: the catalog key refuses a wrong taint; a right one is taken either way', async () => {
    for (const t of WRONG) expect(await patch({ settings: { taints: [t] } }), t).toBe(400);
    expect(await patch({ settings: { taints: ['dedicated=ci:NoSchedule'] } })).toBe(200);
    expect(await patch({ taints: ['dedicated=ci:NoSchedule'] })).toBe(200);
    expect(effective()).toEqual(['dedicated=ci:NoSchedule']);
  });

  it.each(WRONG)('--taint %s is refused or keeps runs away', async (taint) => {
    const status = await patch({ taints: [taint] });
    expect(status === 400 || effective().length === 1, `status ${status}, taints in effect: ${effective().length}`).toBe(
      true,
    );
  });
});
