/**
 * Bug hunt 2026-12-13 (wave 2, pipelines/nodes): a pipeline step on a node (`node`, `docker`, `portainer`,
 * `kubernetes` targets) runs as a node script: its container is labelled `vibem.kind=job`, `vibem.job=<script id>` and
 * — through `runLabel()` (runtime.ts: `labels.run || spec.runId`, `runId: spec.id`) — `vibem.run=<script id>`. The
 * script id is no run row, so the master's OrphanTracker (nodes/orphans.ts `reason`) calls the live container
 * `run_unknown` and `docker stop`s it after the 10 min grace: any node step running longer than 10 min (the default
 * step timeout is 15) is killed mid-way (exit 143). The VM-1568 fix gave clone/commit helpers their run's label; script
 * containers were not covered.
 */
import type { InventoryContainer, NodeInventory } from '@vibem/shared';
import { managedLabels } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ORPHAN_GRACE_MS, OrphanTracker } from '../../../../packages/master/src/nodes/orphans.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

it('a running pipeline script container is not stopped as an orphan', async () => {
  let clock = Date.parse('2026-11-25T10:00:00.000Z');
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const scriptId = '01JZSCR1PT0000000000000000';
  // The labels as runs.ts runScript sets them, plus the run label the Docker runtime adds (runLabel(spec) = spec.runId).
  const labels = {
    ...managedLabels({ kind: 'job', createdBy: 'automation', project: project.id, job: scriptId, node: 'N1' }),
    'vibem.run': scriptId,
  };
  const c: InventoryContainer = {
    id: 'step',
    name: 'vibem-script-step',
    image: 'vibemachine-run',
    state: 'running',
    status: '',
    created_at: '2026-11-25T10:00:00.000Z',
    ports: [],
    labels,
    managed: true,
    project_id: project.id,
    kind: 'job',
    run_id: scriptId,
  };
  const inventory: NodeInventory = { collected_at: '2026-11-25T10:00:00.000Z', containers: [c], images: [] } as never;
  const stops: string[] = [];
  const tracker = new OrphanTracker({
    repos: mdb.repos,
    nodes: {
      list: () => [{ id: 'N1', name: 'n1', settings: {} }] as never,
      inventory: () => ({ inventory }) as never,
      dockerAction: async (_node: string, input: { target: string }) => {
        stops.push(input.target);
        return { ok: true } as never;
      },
    } as never,
    now: () => clock,
  });
  await tracker.sweep();
  clock += ORPHAN_GRACE_MS + 1_000;
  await tracker.sweep();
  expect({ orphan: tracker.orphanOf('N1', 'step')?.reason ?? null, stopped: stops }).toEqual({
    orphan: null,
    stopped: [],
  });
});
