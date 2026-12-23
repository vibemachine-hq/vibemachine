// VM-2222: after a node's detected totals shrink, a stored per-run maximum above the new allocatable refuses every
// other resource setting of the node, and with two such values (CPU and memory of a smaller VM) neither can be fixed
// alone. NodeService.patch compares all per-run maxima, not only the keys the patch sets.
// Expected: the rule of NodeService.patch ("only the keys set by this patch are checked, so an older value beyond
// shrunk totals does not block the fix") and packages/master/test/node-resources.test.ts, task 224; SPEC §4.7.1:
// effective_resources.warnings lists every setting that does not fit the totals, also after the hardware shrank. And the
// stored maximum is what a run without limits of its own gets, so a run is given more CPUs and memory than exist.
import type { Node } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../../../packages/shared/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { createLogger } from '../../../../packages/master/src/logger.js';
import { resolveRunResources, runResources } from '../../../../packages/master/src/runs/resources.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const disk = { total_mb: 467968, free_mb: 300000 };
const BIG = { cpus: 8, ram: { total_mb: 16384, free_mb: 9000 }, disk };
const SMALL = { cpus: 4, ram: { total_mb: 8064, free_mb: 5000 }, disk };

let db: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let node: Node;
beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: createLogger({ level: 'silent' }), db, tokens });
  node = db.repos.nodes.create({ name: 'vm', arch: 'amd64' });
});
afterEach(async () => {
  await app.close();
  db.close();
});

const beat = (totals: typeof BIG) =>
  db.repos.nodes.recordHeartbeat(node.id, { at: new Date().toISOString(), ...totals });
/** One edit of the node's settings, as the UI and `vibem node set` send it: '' = accepted, else the refusal. */
const set = async (settings: Record<string, number | null>) => {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/v1/nodes/${node.id}`,
    headers: { authorization: `Bearer ${owner}` },
    payload: { settings },
  });
  return res.statusCode === 200 ? '' : (res.json() as { error: { message: string } }).error.message;
};

describe('node resource settings after the machine got smaller', () => {
  it('control: an allocatable above the new total does not block another resource setting', async () => {
    beat(BIG);
    expect(await set({ 'allocatable.cpus': 7 })).toBe('');
    beat(SMALL);
    expect(await set({ 'reserve.disk_gb': 10 })).toBe('');
    expect(await set({ 'allocatable.cpus': 3 })).toBe('');
  });

  it('a per-run maximum above the new allocatable does not block another resource setting', async () => {
    beat(BIG);
    expect(await set({ 'per_run_max.memory_mb': 12000 })).toBe('');
    beat(SMALL);
    expect(await set({ 'reserve.disk_gb': 10 })).toBe('');
  });

  it('two per-run maxima above the new allocatable can be fixed one after the other', async () => {
    beat(BIG);
    expect(await set({ 'per_run_max.memory_mb': 12000, 'per_run_max.cpus': 6 })).toBe('');
    beat(SMALL);
    expect(await set({ 'per_run_max.memory_mb': 4000 })).toBe('');
    expect(await set({ 'per_run_max.cpus': 2 })).toBe('');
  });

  it('the node warns about a per-run maximum above its total', async () => {
    beat(BIG);
    expect(await set({ 'per_run_max.memory_mb': 12000 })).toBe('');
    beat(SMALL);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/nodes/${node.id}`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect((res.json() as Node).effective_resources.warnings.join('\n')).toMatch(/per_run_max\.memory_mb/);
  });

  it('a run without limits of its own does not get more CPUs and memory than the smaller machine has', async () => {
    beat(BIG);
    expect(await set({ 'per_run_max.memory_mb': 12000, 'per_run_max.cpus': 6 })).toBe('');
    beat(SMALL);
    const limits = resolveRunResources(db.repos.nodes.get(node.id)!, runResources(DEFAULT_CONFIG)).limits;
    expect(limits.cpus).toBeLessThanOrEqual(SMALL.cpus);
    expect(limits.memory_mb).toBeLessThanOrEqual(SMALL.ram.total_mb);
  });
});
