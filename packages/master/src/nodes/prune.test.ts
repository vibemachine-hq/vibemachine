import type { InventoryContainer, InventoryImage, InventoryVolume, Job, NodeInventory } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import {
  planPrune,
  pruneRunner,
  prunesDue,
  scheduledPruneParams,
  SCHEDULED_PRUNE_GAP_MS,
  type PruneParams,
} from './prune.js';

const T = '2026-11-25T10:00:00.000Z';
const own = (project: string | null, kind: string | null, managed = true) => ({ managed, project_id: project, kind });
const container = (
  id: string,
  name: string,
  state: string,
  image: string,
  o: ReturnType<typeof own>,
  run: string | null = null,
): InventoryContainer => ({
  id,
  name,
  image,
  state,
  status: state,
  created_at: T,
  ports: [],
  labels: {},
  run_id: run,
  ...o,
});
const image = (
  id: string,
  tags: string[],
  created: string,
  o: ReturnType<typeof own>,
  containers = 0,
): InventoryImage => ({
  id,
  tags,
  size_bytes: 1,
  created_at: created,
  containers,
  labels: {},
  ...o,
});
const volume = (name: string, o: ReturnType<typeof own>): InventoryVolume => ({
  name,
  driver: 'local',
  created_at: T,
  labels: {},
  ...o,
});

const inv: NodeInventory = {
  collected_at: T,
  containers: [
    container('c1', 'vibem-run-old', 'exited', 'vibem-project-shop:k1', own('P1', 'run'), 'R_DONE'),
    container('c2', 'vibem-run-live', 'exited', 'vibem-project-shop:k2', own('P1', 'run'), 'R_ACTIVE'),
    container('c3', 'vibem-test-db', 'running', 'postgres:16', own('P1', 'test_stack')),
    container('c4', 'someones-thing', 'exited', 'alpine', own(null, null, false)),
    container('c5', 'vibem-blog-run', 'exited', 'vibem-project-blog:k1', own('P2', 'run'), 'R_B'),
  ],
  images: [
    image('sha256:k1', ['vibem-project-shop:k1'], '2026-11-20T00:00:00.000Z', own('P1', 'image_build'), 1),
    image('sha256:k2', ['vibem-project-shop:k2'], '2026-11-24T00:00:00.000Z', own('P1', 'image_build'), 1),
    image('sha256:k0', ['vibem-project-shop:k0'], '2026-11-10T00:00:00.000Z', own('P1', 'image_build')),
    image('sha256:dd', [], '2026-11-01T00:00:00.000Z', own('P1', 'image_build')),
    image('sha256:alp', ['alpine:latest'], T, own(null, null, false)),
  ],
  volumes: [
    volume('vibem-test-shop-db', own('P1', 'test_stack')),
    volume('vibem-dev-data', own(null, null, false)),
    volume('vibem-shop-run-cache', own('P1', 'run')),
  ],
  networks: [],
  truncated: false,
  error: null,
};
const params = (p: Partial<PruneParams> = {}): PruneParams => ({
  node_id: 'N',
  project_id: null,
  containers: true,
  images: true,
  volumes: false,
  dry_run: true,
  ...p,
});

describe('docker prune (task 247)', () => {
  it('plans stopped managed containers, unused images except the newest per project, throwaway volumes', () => {
    const plan = planPrune(inv, params({ volumes: true }), new Set(['R_ACTIVE']));
    expect(plan.map((i) => `${i.kind} ${i.name}`)).toEqual([
      'container vibem-run-old',
      'container vibem-blog-run',
      // k1 was held only by the pruned container; k2 is held by an active run's container and is the newest.
      'image vibem-project-shop:k1',
      'image vibem-project-shop:k0',
      'image dd',
      'volume vibem-test-shop-db',
    ]);
    // Project scope and kinds.
    expect(planPrune(inv, params({ project_id: 'P2', images: false }), new Set()).map((i) => i.name)).toEqual([
      'vibem-blog-run',
    ]);
    expect(planPrune(inv, params({ containers: false }), new Set()).map((i) => i.name)).toEqual([
      'vibem-project-shop:k0',
      'dd',
    ]);
  });

  describe('runner', () => {
    const dbs: ReturnType<typeof memoryDb>[] = [];
    afterEach(() => dbs.splice(0).forEach((d) => d.close()));

    it('dry run lists; apply removes containers first through the audited action path and reports failures', async () => {
      const db = memoryDb();
      dbs.push(db);
      const done: string[] = [];
      const nodes = {
        load: () => ({ id: 'N', name: 'pi' }) as never,
        inventory: () => ({ node_id: 'N', node_name: 'pi', received_at: T, inventory: inv }),
      };
      const actions = {
        perform: (_g: unknown, actor: string, req: { action: string; target: string }) => {
          if (req.target === 'sha256:dd') return Promise.reject(new Error('conflict: image is in use'));
          done.push(`${actor} ${req.action} ${req.target}`);
          return Promise.resolve({} as never);
        },
      };
      const run = pruneRunner(nodes, actions, db.repos);
      const logs: string[] = [];
      const ctx = (p: PruneParams) => ({
        job: { created_by: 'owner' } as Job,
        params: p as never,
        attempt: 1,
        signal: new AbortController().signal,
        progress: () => undefined,
        log: (l: string) => logs.push(l),
      });
      const preview = (await run(ctx(params()))) as { would_remove: unknown[] };
      expect(preview.would_remove).toHaveLength(6); // no active runs in this db: c2 goes too
      expect(done).toEqual([]);
      expect(logs).toContain('would remove container vibem-run-old (run exited)');

      const applied = (await run(ctx(params({ dry_run: false })))) as {
        removed: { name: string }[];
        failed: { name: string; error: string }[];
      };
      expect(done[0]).toBe('owner container.rm c1');
      expect(applied.removed.map((i) => i.name)).toEqual([
        'vibem-run-old',
        'vibem-run-live',
        'vibem-blog-run',
        'vibem-project-shop:k1',
        'vibem-project-shop:k0',
      ]);
      expect(applied.failed).toEqual([expect.objectContaining({ name: 'dd', error: 'conflict: image is in use' })]);
    });
  });
});

describe('scheduled prune (task VM-134)', () => {
  // 2026-11-29 is a Sunday.
  const sunday3am = Date.parse('2026-11-29T03:30:00.000Z');
  const nodes = [
    { id: 'a', status: 'ready' as const, settings: { 'maintenance.prune_window': 'Sun 03:00-04:00' } },
    { id: 'b', status: 'ready' as const, settings: {} },
    { id: 'c', status: 'cordoned' as const, settings: { 'maintenance.prune_window': 'Sun 03:00-04:00' } },
  ];
  it('ready nodes inside their window, at most once per day', () => {
    expect(prunesDue(nodes, sunday3am, 'UTC', new Map())).toEqual(['a']);
    expect(prunesDue(nodes, sunday3am, 'UTC', new Map([['a', sunday3am - 600_000]]))).toEqual([]);
    expect(prunesDue(nodes, sunday3am, 'UTC', new Map([['a', sunday3am - SCHEDULED_PRUNE_GAP_MS]]))).toEqual(['a']);
    expect(prunesDue(nodes, sunday3am + 3600_000, 'UTC', new Map())).toEqual([]);
    expect(prunesDue(nodes, sunday3am - 86_400_000, 'UTC', new Map())).toEqual([]);
  });
  it('removes stopped containers and unused images for real, never volumes', () => {
    expect(scheduledPruneParams('a')).toEqual({
      node_id: 'a',
      project_id: null,
      containers: true,
      images: true,
      volumes: false,
      dry_run: false,
    });
  });
});
