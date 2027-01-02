// Node problems (task VM-469): what the master derives from a node's stored state, most serious first.
import { PROTOCOL_VERSION, type Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { dockerDownSince, dockerLastOkAt, nodeProblems } from './problems.js';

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
    expect(p!.message).toContain(': update the node.');
  });

  it('a refused node that follows the master says that its update comes by itself (VM-2320)', () => {
    const auto_update = { channel: 'follow_master', update_available: true } as Node['auto_update'];
    const found = nodeProblems(node({ status: 'cordoned', cordon_reason: 'protocol_mismatch', auto_update }), {
      now: NOW,
    });
    expect(found.map((p) => p.code)).toEqual(['protocol_mismatch']);
    expect(found[0]!.message).toContain('its automatic update reaches it when it connects again');
  });

  it('each cordon reason and draining have their own problem', () => {
    expect(codes(node({ status: 'cordoned', cordon_reason: 'owner' }))).toEqual(['cordoned_by_owner']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'auto_update' }))).toEqual(['cordoned_for_update']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'update_plan' }))).toEqual(['cordoned_for_update']);
    expect(codes(node({ status: 'cordoned', cordon_reason: 'drain' }))).toEqual(['cordoned']);
    expect(codes(node({ status: 'cordoned', cordon_reason: null }))).toEqual(['cordoned']);
    expect(codes(node({ status: 'draining' }))).toEqual(['draining']);
    expect(nodeProblems(node({ status: 'draining' }), { now: NOW })[0]?.fix).toEqual({
      action: 'uncordon',
      label: 'Cancel drain',
    });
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
    expect(all.find((p) => p.code === 'disk_low')!.message).toMatch(/^Only 4% of the host disk is free/);
    expect(all.find((p) => p.code === 'too_hot')!.title).toBe('Too hot — 85 °C');
    expect(all.find((p) => p.code === 'node_image_outdated')!.message).toBe('0.4.1 is available on stable');
  });
});

describe('docker_unavailable since (VM-606)', () => {
  const T0 = '2026-12-02T12:00:38.000Z';
  const T1 = '2026-12-02T12:02:00.000Z';
  const T2 = '2026-12-02T12:20:00.000Z';

  it('keeps the first failing heartbeat across later ones and clears once Docker is back', () => {
    const first = dockerDownSince({ at: '2026-12-02T12:00:08.000Z', docker_ok: true }, false, T0);
    expect(first).toBe(T0);
    const second = dockerDownSince({ at: T0, docker_ok: false, docker_down_since: first }, false, T1);
    expect(second).toBe(T0);
    expect(dockerDownSince({ at: T1, docker_ok: false, docker_down_since: second }, false, T2)).toBe(T0);
    expect(dockerDownSince({ at: T2, docker_ok: false, docker_down_since: T0 }, true, T2)).toBeUndefined();
    expect(dockerDownSince({ at: T2, docker_ok: false, docker_down_since: T0 }, undefined, T2)).toBeUndefined();
    // No previous heartbeat (first ever) and a heartbeat stored before the stamp existed.
    expect(dockerDownSince(null, false, T0)).toBe(T0);
    expect(dockerDownSince({ at: T0, docker_ok: false }, false, T2)).toBe(T0);
  });

  it('the problem says since Docker went down, not since the latest heartbeat', () => {
    const p = nodeProblems(node({ hb: { at: T2, docker_ok: false, docker_down_since: T0 } }), {
      now: Date.parse(T2) + 5_000,
    }).find((x) => x.code === 'docker_unavailable');
    expect(p?.since).toBe(T0);
  });
});

describe('behind_master (VM-1333)', () => {
  const problems = (n: Node, masterVersion: string | null = '0.5.0') =>
    nodeProblems(n, { now: NOW, masterVersion }).filter((p) => p.code === 'behind_master');

  it('a node on another version than the master says why it is not updated and how', () => {
    const [p] = problems(
      node({
        auto_update: { channel: 'off', reason: 'auto-update is off (maintenance.auto_update)' },
      } as Partial<Node>),
    );
    expect(p).toMatchObject({ severity: 'warning', title: 'Behind the master — 0.4.0' });
    expect(p!.message).toBe(
      'deck runs VibeMachine 0.4.0, the master 0.5.0, and does not update by itself: auto-update is off ' +
        '(maintenance.auto_update). Update it on its page (Update node, or vibem node update deck), or set its ' +
        'auto-update channel (maintenance.auto_update) to follow_master.',
    );
  });

  it('not for the same version, the master’s own node, a protocol cordon or an update on its way', () => {
    expect(problems(node(), '0.4.0')).toEqual([]);
    expect(problems(node(), null)).toEqual([]);
    expect(problems(node({ role: 'master+node' } as Partial<Node>))).toEqual([]);
    expect(problems(node({ status: 'cordoned', cordon_reason: 'protocol_mismatch' }))).toEqual([]);
    expect(problems(node({ auto_update: { update_available: true, reason: 'x' } } as Partial<Node>))).toEqual([]);
    expect(
      problems(node({ auto_update: { update_available: false, in_progress: { version: '0.5.0' } } } as Partial<Node>)),
    ).toEqual([]);
  });
  it('a nightly master (VM-1616): not for a node on its commit or, commits unknown, on its X.Y.Z', () => {
    const C = 'c'.repeat(40);
    const off = { channel: 'off', reason: 'off', current: { version: '0.4.0', commit: C } };
    const onCommit = (commit: string) =>
      nodeProblems(node({ auto_update: { ...off, current: { version: '0.4.0', commit } } } as Partial<Node>), {
        now: NOW,
        masterVersion: '0.4.0-nightly.20261211',
        masterCommit: C,
      }).filter((p) => p.code === 'behind_master');
    expect(onCommit(C)).toEqual([]);
    expect(onCommit('d'.repeat(40)).map((p) => p.title)).toEqual(['Behind the master — 0.4.0']);
    expect(problems(node(), '0.4.0-nightly.20261211')).toEqual([]);
    expect(problems(node(), '0.5.0-nightly.20261211')).toHaveLength(1);
  });

  it('follow_master (VM-1593): not while it is about to update itself; after a failure or 2 h of waiting for runs', () => {
    const all = (n: Node) => nodeProblems(n, { now: NOW, masterVersion: '0.5.0' }).map((p) => p.code);
    const follow = (over: object) =>
      node({
        auto_update: { channel: 'follow_master', update_available: true, reason: 'x', in_progress: null, ...over },
      } as Partial<Node>);
    // About to update (no job yet) or its job waiting for runs under 2 h: neither behind nor "update available".
    expect(all(follow({}))).not.toContain('behind_master');
    expect(all(follow({}))).not.toContain('node_image_outdated');
    const since = (ms: number) => ({ version: '0.5.0', commit: 'c', since: new Date(NOW - ms).toISOString() });
    expect(all(follow({ in_progress: since(3_600_000) }))).not.toContain('behind_master');
    const [late] = problems(follow({ in_progress: since(3 * 3_600_000) }));
    expect(late?.message).toMatch(/its automatic update has waited over 2 h for its active runs to end/);
    // A failed automatic update leaves no update offered by itself: behind, with the reason.
    const [failed] = problems(follow({ update_available: false, reason: 'the automatic update to 0.5.0 failed' }));
    expect(failed?.message).toContain('does not update by itself: the automatic update to 0.5.0 failed');
  });
});

describe('dockerLastOkAt (VM-2705)', () => {
  it('stamps while Docker answers, carries it over, and takes the time of a heartbeat stored before the stamp', () => {
    const [a, b] = ['2026-12-02T12:00:00.000Z', '2026-12-02T12:00:30.000Z'];
    expect(dockerLastOkAt(null, true, a)).toBe(a);
    expect(dockerLastOkAt({ at: a, docker_ok: false, docker_last_ok_at: a }, false, b)).toBe(a);
    expect(dockerLastOkAt({ at: a, docker_ok: true }, false, b)).toBe(a);
    expect(dockerLastOkAt({ at: a, docker_ok: true }, undefined, b)).toBe(a);
    expect(dockerLastOkAt({ at: a, docker_ok: false }, false, b)).toBeUndefined();
    expect(dockerLastOkAt(null, false, b)).toBeUndefined();
  });
});
