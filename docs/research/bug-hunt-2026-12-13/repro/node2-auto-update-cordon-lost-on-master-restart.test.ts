/**
 * Bug hunt 2026-12-13 (wave 2, nodes): an automatic node update (channel `latest`/`stable`, auto-updater.ts) cordons
 * the node (`cordon_reason: auto_update`) and keeps what is in flight only in memory (`pending`). A master restart
 * while the node updates (≤ 10 min window) loses it: the node comes back on the target build but nobody uncordons it
 * (settle() iterates the empty map, maybeUpdate() skips nodes that are not `ready`), so it takes no runs until the owner
 * uncordons it by hand — while the node page says "it is uncordoned when the node is back on the new build".
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { NodeAutoUpdater } from '../../../../packages/master/src/nodes/auto-updater.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const C_OLD = 'a'.repeat(40);
const C_NEW = 'b'.repeat(40);
const IMAGE = `ghcr.io/vibemachine-hq/vibemachine:v0.4.0@sha256:${'b'.repeat(64)}`;
const T0 = Date.parse('2026-12-02T03:00:00.000Z');

let mdb: MasterDatabase;
let live: Map<string, { commit: string | null }>;

const updater = () =>
  new NodeAutoUpdater({
    repos: mdb.repos,
    nodes: {
      liveBuild: (id) => live.get(id) ?? null,
      connected: (id) => live.has(id),
      selfUpdate: () => Promise.resolve({ container: 'vibem-node', from_image: 'a', to_image: IMAGE, helper: 'h' }) as never,
    },
    build: () => ({ version: '0.4.0', commit: C_NEW, dirty: false, release: false, image: IMAGE }),
    now: () => T0,
  });

beforeEach(() => {
  mdb = memoryDb();
  live = new Map();
});
afterEach(() => mdb.close());

it('a node cordoned for an auto-update is uncordoned when it is back on the target after a master restart', async () => {
  const n = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  mdb.repos.nodes.update(n.id, { settings: { 'maintenance.auto_update': 'latest' } as never, vibem_version: '0.4.0' });
  live.set(n.id, { commit: C_OLD });
  await updater().tick('UTC');
  expect(mdb.repos.nodes.get(n.id)!.status).toBe('cordoned');

  // The master restarts (a new updater, nothing in memory); the node comes back on the target build.
  const restarted = updater();
  live.set(n.id, { commit: C_NEW });
  restarted.settle();
  await restarted.tick('UTC');
  await restarted.tick('UTC');
  expect(mdb.repos.nodes.get(n.id)).toMatchObject({ status: 'ready' });
});
