// Node re-check (task VM-37): pending OS updates, a needed reboot and an old agent → lines of the updates digest (VM-486).
import type { Node, NodeOsUpdates } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { NodeUpdateMonitor, nodeUpdateReport } from './updates.js';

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

describe('NodeUpdateMonitor (task VM-37, VM-486)', () => {
  it('refreshes the updates digest only when a node check, agent, setting or status changed', () => {
    let refreshed = 0;
    const m = new NodeUpdateMonitor({ digest: { refresh: () => (refreshed++, null) } });
    m.onHeartbeat(node(updates()));
    m.onHeartbeat(node(updates())); // the same check again: nothing
    expect(refreshed).toBe(1);
    m.onHeartbeat(node(updates({ checked_at: '2026-11-30T18:00:00.000Z', count: 3 })));
    m.onHeartbeat(node(updates({ checked_at: '2026-11-30T18:00:00.000Z', count: 3 }), { vibem_version: '0.4.1' }));
    m.onHeartbeat(
      node(updates({ checked_at: '2026-11-30T18:00:00.000Z', count: 3 }), {
        vibem_version: '0.4.1',
        settings: { 'maintenance.update_check': false },
      }),
    );
    expect(refreshed).toBe(4);
  });

  it('the report names its parts and the upgrade command for the digest', () => {
    const r = nodeUpdateReport(node(updates()), '0.4.1')!;
    expect(r.parts).toEqual(['2 OS updates (1 security)', 'node agent 0.4.0 (master 0.4.1)']);
    expect(r.command).toBe('sudo apt-get update && sudo apt-get upgrade');
    expect(r.agent_old).toBe(true);
  });
});
