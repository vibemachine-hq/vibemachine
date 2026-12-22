// VM-2222 (core bug hunt 2026-12-22): the global controller's chats run in one shared container (VM-2121) whose
// `vibem.run` label is `shared-controller-<project>`, which is no run. The master's orphan sweep takes it for the
// container of an unknown run and stops it after 10 minutes, with every chat session in it (the same mistake as VM-1568
// and VM-1798). Expected (SPEC §10, VM-2121): the container lives until its last session ends. The container is created
// by the real node runtime (only the Docker engine is a stand-in) and reported with the node's own inventory code.
import { Duplex } from 'node:stream';
import type { InventoryContainer, NodeInventory, RuntimeSpec } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { ORPHAN_GRACE_MS, OrphanTracker } from '../../../../packages/master/src/nodes/orphans.js';
import { controllerShareKey } from '../../../../packages/master/src/runs/dispatch.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { toContainer } from '../../../../packages/node/src/docker/inventory.js';
import { DockerRuntime } from '../../../../packages/node/src/docker/runtime.js';

const SESSIONS = '/data/workspaces/global/sessions';
const T0 = Date.parse('2026-12-22T10:00:00.000Z');

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

/** A Docker engine that keeps the containers it was asked to create. */
function engine() {
  const containers: { Id: string; Names: string[]; State: string; Labels: Record<string, string>; Created: number }[] =
    [];
  const open = () => new Duplex({ read() {}, write: (_c, _e, cb) => cb() });
  const api = {
    json: (method: string, path: string, body?: { Labels?: Record<string, string> }) => {
      if (method === 'POST' && path.startsWith('/containers/create')) {
        const Id = `c${containers.length + 1}`;
        const name = decodeURIComponent(path.split('name=')[1]!);
        containers.push({ Id, Names: [`/${name}`], State: 'running', Labels: body?.Labels ?? {}, Created: T0 / 1000 });
        return Promise.resolve({ Id });
      }
      if (path.startsWith('/images/')) return Promise.resolve({ Config: { Entrypoint: ['/entrypoint.sh'] } });
      if (method === 'GET') return Promise.resolve([]);
      return Promise.resolve({});
    },
    execAttach: () => Promise.resolve({ execId: 'e1', stream: open() }),
    execInspect: () => Promise.resolve({ running: true, exitCode: null }),
    exec: () => Promise.resolve(''),
    attach: () => Promise.resolve(open()),
    putArchive: () => Promise.resolve(),
  };
  return { api, containers };
}

async function world(share: boolean) {
  const project = db.repos.projects.create({ slug: 'global', name: 'Global', internal: true } as never);
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
  const e = engine();
  const runtime = new DockerRuntime({ engine: e.api as never, selfContainer: null });
  for (let i = 0; i < 2; i++) {
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'controller',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      node_id: node.id,
    } as never);
    // The labels and mounts as packages/node/src/runs.ts gives them.
    const spec: RuntimeSpec = {
      runId: run.id,
      image: 'vibemachine-run:dev',
      argv: ['claude', '-p'],
      env: {},
      cwd: `${SESSIONS}/${run.id}/ws`,
      mounts: [{ source: `${SESSIONS}/${run.id}/ws`, target: `${SESSIONS}/${run.id}/ws`, readonly: false }],
      labels: {
        'vibem.run': run.id,
        'vibem.project': project.id,
        'vibem.mode': 'controller',
        'vibem.node': node.id,
      },
      ...(share ? { share: { key: controllerShareKey(project.id) } } : {}),
    };
    await runtime.start(spec);
  }
  const containers: InventoryContainer[] = e.containers.map((c) => toContainer(c as never));
  const inventory = { containers, images: [], volumes: [], networks: [], truncated: false, error: null };
  const stopped: string[] = [];
  let now = T0;
  const tracker = new OrphanTracker({
    repos: db.repos,
    nodes: {
      list: () => [node],
      inventory: () => ({ inventory: inventory as unknown as NodeInventory }),
      dockerAction: (_id: string, a: { action: string; target: string }) => {
        stopped.push(`${a.action} ${containers.find((c) => c.id === a.target)?.name}`);
        return Promise.resolve({ ok: true });
      },
    } as never,
    now: () => now,
  });
  await tracker.sweep();
  now += ORPHAN_GRACE_MS + 1000;
  await tracker.sweep();
  return { containers, stopped, reasons: containers.map((c) => tracker.orphanOf(node.id, c.id)?.reason ?? null) };
}

describe('VM-2222 the orphan sweep and the global controller', () => {
  it('control: two running sessions with a container each are left alone', async () => {
    const w = await world(false);
    expect(w.containers).toHaveLength(2);
    expect(w.stopped).toEqual([]);
  });

  it('two running sessions in the shared container are left alone too', async () => {
    const w = await world(true);
    expect(w.containers).toHaveLength(1);
    expect({ stopped: w.stopped, reasons: w.reasons }).toEqual({ stopped: [], reasons: [null] });
  });
});
