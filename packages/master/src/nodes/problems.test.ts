// Node problems (task VM-469): what the master derives from a node's stored state, most serious first.
import { PROTOCOL_VERSION, type Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { nodeProblems } from './problems.js';

const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const DISK = {
  used_mb: 1000,
  budget_mb: 100_000,
  used_pct: 1,
  host_free_pct: 60,
  pressure: false,
  below_floor: false,
  accepting_runs: true,
};

const node = (over: Partial<Node> & { hb?: Partial<NonNullable<Node['last_heartbeat']>> | null } = {}): Node => {
  const { hb, ...rest } = over;
  return {
    id: '01N1',
    name: 'deck',
    status: 'ready',
    cordon_reason: null,
    vibem_version: '0.4.0',
    capacity: { max_runs: 2, min_free_ram_mb: 512, max_temp_c: 80 },
    effective_resources: { disk: DISK },
    last_heartbeat: hb === null ? null : { at: '2026-12-02T11:59:30.000Z', docker_ok: true, temperature: 50, ...hb },
    ...rest,
  } as unknown as Node;
};

const codes = (n: Node, statusSince: string | null = null) =>
  nodeProblems(n, { now: NOW, statusSince }).map((p) => p.code);

describe('nodeProblems (task VM-469)', () => {
  it('a healthy node has none', () => {
    expect(nodeProblems(node(), { now: NOW })).toEqual([]);
  });

  it('a protocol cordon says to update, since its status event, with Uncordon as the fix', () => {
    const [p, ...rest] = nodeProblems(
      node({ status: 'cordoned', cordon_reason: 'protocol_mismatch', vibem_version: '0.3.9' }),
      {
        now: NOW,
        statusSince: '2026-12-02T09:00:00.000Z',
      },
    );
    expect(rest).toEqual([]);
    expect(p).toEqual({
      code: 'protocol_mismatch',
      severity: 'error',
      title: 'Protocol mismatch — update needed',
      message: expect.stringContaining(
        `deck runs VibeMachine 0.3.9, which does not speak this master's node protocol (${PROTOCOL_VERSION - 1}–${PROTOCOL_VERSION})`,
      ),
      since: '2026-12-02T09:00:00.000Z',
      fix: { action: 'uncordon', label: 'Uncordon' },
    });
  });

  it('each cordon reason and draining have their own problem', () => {
    expect(codes(node({ status: 'cordoned', cordon_reason: 'owner' }))).toEqual(['cordoned_by_owner']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'auto_update' }))).toEqual(['cordoned_for_update']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'update_plan' }))).toEqual(['cordoned_for_update']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'drain' }))).toEqual(['cordoned']);
    expect(codes(node({ status: 'cordoned', cordon_reason: null }))).toEqual(['cordoned']);
    expect(codes(node({ status: 'draining' }))).toEqual(['draining']);
  });

  it('offline, never connected, Docker down, disk, heat and an update; errors first', () => {
    const stale = node({ hb: { at: '2026-12-02T11:00:00.000Z' } });
    expect(nodeProblems(stale, { now: NOW })[0]).toMatchObject({
      code: 'unreachable',
      title: 'Offline — no heartbeat',
      since: '2026-12-02T11:00:00.000Z',
    });
    // The time is `since` (shown as "since 2 min ago"); the message has no raw timestamp (VM-485).
    expect(nodeProblems(stale, { now: NOW })[0]!.message).not.toMatch(/\d{4}-\d\d-\d\dT/);
    expect(nodeProblems(node({ hb: null }), { now: NOW })[0]).toMatchObject({ title: 'Never connected', since: null });
    const many = node({
      status: 'cordoned',
      cordon_reason: 'owner',
      hb: { docker_ok: false, temperature: 85 },
      effective_resources: { disk: { ...DISK, below_floor: true, host_free_pct: 4, accepting_runs: false } } as never,
      auto_update: { update_available: true, reason: '0.4.1 is available on stable' } as never,
    });
    expect(codes(many)).toEqual([
      'docker_unavailable',
      'disk_low',
      'cordoned_by_owner',
      'too_hot',
      'node_image_outdated',
    ]);
    const all = nodeProblems(many, { now: NOW });
    expect(all.find((p) => p.code === 'disk_low')).toMatchObject({ title: 'Disk full — no new runs' });
    expect(all.find((p) => p.code === 'disk_low')!.message).toMatch(/^Only 4 % of the host disk is free/);
    expect(all.find((p) => p.code === 'too_hot')!.title).toBe('Too hot — 85 °C');
    expect(all.find((p) => p.code === 'node_image_outdated')!.message).toBe('0.4.1 is available on stable');
  });
});
