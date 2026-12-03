// Removing a node resolves its open health and node items (task VM-326): offline, tool installs, provisioning and smoke
// reports wait for nothing once the node is gone; other nodes' items, questions and approvals stay.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { NodeService } from './service.js';

let mdb: MasterDatabase;
let svc: NodeService;
beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('NodeService.remove resolves the node items (task VM-326)', () => {
  it("resolves the removed node's health and node items with a note; leaves the rest open", async () => {
    const gone = mdb.repos.nodes.create({ name: 'vibem-test-machine', arch: 'amd64' });
    const other = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const item = (title: string, type: 'health' | 'node' | 'question', node_id: string | null) =>
      mdb.repos.inbox.create({ type, title, node_id, created_by: 'system', context: 'why' });
    const offline = item('Node vibem-test-machine is offline', 'health', gone.id);
    const preinstall = item('Tool preinstall failed on vibem-test-machine: …', 'health', gone.id);
    const smoke = item('Node "vibem-test-machine" provisioned — smoke test passed', 'node', gone.id);
    const question = item('Keep the machine?', 'question', gone.id);
    const elsewhere = item('Node pi is offline', 'health', other.id);
    const global = item('Backups are off', 'health', null);

    await svc.remove(gone.id, 'owner');

    const status = (id: string) => mdb.repos.inbox.get(id)?.status;
    expect([offline, preinstall, smoke].map((i) => status(i.id))).toEqual(['resolved', 'resolved', 'resolved']);
    expect([question, elsewhere, global].map((i) => status(i.id))).toEqual(['open', 'open', 'open']);
    expect(mdb.repos.inbox.get(offline.id)?.context).toBe('why\n\nResolved: node removed (vibem-test-machine).');
    const resolved = mdb.repos.events
      .list({ types: ['inbox.resolved'], limit: 10 })
      .map((e) => e.summary)
      .sort();
    expect(resolved).toEqual([
      'Node "vibem-test-machine" provisioned — smoke test passed (node removed)',
      'Node vibem-test-machine is offline (node removed)',
      'Tool preinstall failed on vibem-test-machine: … (node removed)',
    ]);
  });
});
