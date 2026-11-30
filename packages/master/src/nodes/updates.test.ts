// Node re-check (task VM-37): pending OS updates, a needed reboot and an old agent → one self-resolving health item.
import type { Node, NodeOsUpdates } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { NodeUpdateMonitor, nodeUpdateReport, nodeUpdatesKey } from './updates.js';

const updates = (o: Partial<NodeOsUpdates> = {}): NodeOsUpdates => ({
  checked_at: '2026-11-30T12:00:00.000Z',
  manager: 'apt',
  source: 'host',
  count: 2,
  security: 1,
  packages: [
    { name: 'bash', from: '5.2.15-2+b7', to: '5.2.15-2+b8' },
    { name: 'tzdata', from: '2025a', to: '2025b' },
  ],
  reboot_required: false,
  ...o,
});
const node = (u: NodeOsUpdates | undefined, extra: Partial<Node> = {}) =>
  ({
    id: 'N1',
    name: 'pi',
    vibem_version: '0.4.0',
    settings: {},
    last_heartbeat: { system: u ? { updates: u } : undefined },
    ...extra,
  }) as unknown as Node;

describe('nodeUpdateReport (task VM-37)', () => {
  it('lists pending updates with security count, how to apply, the recipe and how to turn it off', () => {
    const r = nodeUpdateReport(node(updates()), '0.4.0')!;
    expect(r.title).toBe('Node pi: 2 OS updates (1 security)');
    expect(r.urgency).toBe('normal');
    expect(r.context).toContain('- bash 5.2.15-2+b7 → 5.2.15-2+b8');
    expect(r.context).toContain('`sudo apt-get update && sudo apt-get upgrade`');
    expect(r.context).toContain('node-recipe-pi');
    expect(r.context).toContain('maintenance.update_check=false');
  });

  it('reboot and an old agent are due too; nothing due → null', () => {
    const r = nodeUpdateReport(node(updates({ count: 0, security: 0, packages: [], reboot_required: true })), '0.4.1')!;
    expect(r.title).toBe('Node pi: reboot required, node agent 0.4.0 (master 0.4.1)');
    expect(r.context).toContain('vibem node drain pi');
    expect(nodeUpdateReport(node(updates({ count: 1, security: 0 })), '0.4.0')!.urgency).toBe('low');
    expect(nodeUpdateReport(node(updates({ count: 0, security: 0, packages: [] })), '0.4.0')).toBeNull();
    expect(nodeUpdateReport(node(undefined), '0.4.0')).toBeNull();
  });
});

describe('NodeUpdateMonitor (task VM-37)', () => {
  it('raises one item, updates its text silently, resolves when clean, and honours the node setting', () => {
    const db = memoryDb();
    const m = new NodeUpdateMonitor({ repos: db.repos, masterVersion: '0.4.0' });
    const open = () => db.repos.inbox.list({ status: 'open', type: 'health' });
    m.onHeartbeat(node(updates()));
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({
      dedup_key: nodeUpdatesKey('N1'),
      node_id: 'N1',
      title: 'Node pi: 2 OS updates (1 security)',
    });
    // The same check again: nothing happens.
    m.onHeartbeat(node(updates()));
    // A newer check with more updates: the same item, new text.
    m.onHeartbeat(node(updates({ checked_at: '2026-11-30T18:00:00.000Z', count: 3 })));
    expect(open()).toHaveLength(1);
    expect(open()[0]!.title).toBe('Node pi: 3 OS updates (1 security)');
    // Applied: resolved.
    m.onHeartbeat(node(updates({ checked_at: '2026-12-01T00:00:00.000Z', count: 0, security: 0, packages: [] })));
    expect(open()).toHaveLength(0);
    // Turned off: no item even with updates.
    m.onHeartbeat(
      node(updates({ checked_at: '2026-12-01T06:00:00.000Z' }), { settings: { 'maintenance.update_check': false } }),
    );
    expect(open()).toHaveLength(0);
    db.close();
  });
});
