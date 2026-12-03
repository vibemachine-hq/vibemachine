// A run's test machine joined as a node (VM-667) is a quiet fixture: no tool preinstall, no package sync, no tool
// update checks, no doctor or health-watch items — while the same checks of a normal node still run.
import { TEST_NODE_LABEL, TEST_NODE_RUN_LABEL, TEST_NODE_TAINT, type DoctorStatus, type Node } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import type { DoctorCheckDef } from '../doctor/checks.js';
import { HealthWatch, WATCH_DEFAULTS } from '../doctor/watch.js';
import { quietNodeIds } from '../inbox/health.js';
import { PackageSyncTrigger } from '../packages/service.js';
import { ToolPreinstallTrigger } from '../tools/preinstall.js';
import { ToolUpdateScheduler } from '../tools/updates.js';

let db: MasterDatabase;
let real: Node;
let fixture: Node;

beforeEach(() => {
  db = memoryDb();
  real = db.repos.nodes.create({ name: 'deck', url: 'http://deck', arch: 'amd64' } as never) as Node;
  const t = db.repos.nodes.create({ name: 'vm270-amd64', url: 'http://t', arch: 'amd64' } as never) as Node;
  fixture = db.repos.nodes.update(t.id, {
    labels: { [TEST_NODE_LABEL]: 'abcd1234-1', [TEST_NODE_RUN_LABEL]: '01RUN000000000000000000000' },
    taints: [TEST_NODE_TAINT],
  } as never) as Node;
  db.repos.config.put({ tools: { preinstall: ['claude'] }, packages: { shared: ['ripgrep'] } } as never);
});
afterEach(() => db.close());

const nodes = () => ({
  connectedNodes: () => [real, fixture],
  protocolOf: () => 99,
  load: (id: string) => db.repos.nodes.get(id)!,
});

describe('test-machine nodes are quiet (VM-667)', () => {
  it('quietNodeIds lists only test nodes', () => {
    expect([...quietNodeIds(db.repos)]).toEqual([fixture.id]);
    expect(quietNodeIds({}).size).toBe(0);
  });

  it('no tool preinstall pass, no package sync and no tool update check on a test node', () => {
    const queued: string[] = [];
    const jobs = {
      enqueue: (j: { kind: string; node_id: string }) => (
        queued.push(`${j.kind}@${j.node_id}`),
        { job: j, created: true }
      ),
    } as never;
    const preinstall = new ToolPreinstallTrigger({ jobs, nodes: nodes() as never, repos: db.repos });
    preinstall.onConnected(fixture.id);
    preinstall.onConnected(real.id);
    const packages = new PackageSyncTrigger({ jobs, nodes: nodes() as never, repos: db.repos });
    packages.onConnected(fixture.id, true);
    packages.onConnected(real.id, true);
    new ToolUpdateScheduler({ jobs, nodes: nodes() as never, repos: db.repos }).tick();
    expect(queued.every((q) => q.endsWith(`@${real.id}`))).toBe(true);
    expect(queued.map((q) => q.split('@')[0]).sort()).toEqual(['package_sync', 'tool_preinstall', 'tool_update']);
  });

  it('the health watch raises no item about a test node, while the same check of a normal node does', async () => {
    const status: Record<string, DoctorStatus> = { [real.id]: 'fail', [fixture.id]: 'fail' };
    const check = (node: Node): DoctorCheckDef => ({
      id: 'node',
      title: `node ${node.name}`,
      run: () => [
        {
          id: 'node.connection',
          title: 'Node connection',
          status: status[node.id]!,
          detail: 'gone',
          fix: 'fix it',
          scope: 'node' as const,
          node_id: node.id,
          node_name: node.name,
        },
      ],
    });
    const w = new HealthWatch({
      deps: { now: () => Date.now(), version: 't', dataDir: null },
      repos: db.repos,
      config: () => ({ ...WATCH_DEFAULTS, fail_after: 1 }),
      checks: [check(real), check(fixture)],
    });
    await w.tick();
    expect(db.repos.inbox.list({ status: 'open', type: 'health' }).map((i) => i.node_id)).toEqual([real.id]);
  });
});
