import { EMPTY_RUN_STAMPS, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { canonicalJson, groupRuns, mcpStamp, stampHash } from './stamps.js';

const run = (over: Partial<Run> & { cli?: string | null; first?: string }): Run =>
  ({
    id: '01M8A0000000000000000000AA',
    status: 'succeeded',
    model: 'm1',
    usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.1 },
    ...over,
    stamps: { ...EMPTY_RUN_STAMPS, cli_version: over.cli ?? null, first_started_at: over.first },
  }) as Run;

describe('version stamp helpers (task 156)', () => {
  it('hashes canonical JSON: key order does not matter, values do', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe('{"a":{"c":null,"d":[2,1]},"b":1}');
    expect(stampHash({ a: 1, b: 2 })).toBe(stampHash({ b: 2, a: 1 }));
    expect(stampHash({ a: 1 })).not.toBe(stampHash({ a: 2 }));
    expect(stampHash('text')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('stamps an MCP entry with revision, pinned version and allowlist', () => {
    expect(
      mcpStamp({
        name: 'x',
        version: 3,
        install: { kind: 'npx', package: 'p', version: '1.2.3' },
        tool_allowlist: ['a'],
      }),
    ).toEqual({ name: 'x', revision: 3, version: '1.2.3', tools: ['a'] });
    expect(mcpStamp({ name: 'y', version: 1, install: null, tool_allowlist: [] }).version).toBeNull();
  });

  it('groups by columns and stamps with outcome counts and usage sums, largest first', () => {
    const stats = groupRuns(
      [
        run({ cli: '1.0' }),
        run({ cli: '1.0', status: 'failed' }),
        run({ cli: '2.0', status: 'running' }),
        run({ cli: null, status: 'lost', model: 'm2' }),
      ],
      ['cli_version'],
    );
    expect(stats.total).toBe(4);
    expect(stats.groups).toEqual([
      {
        key: { cli_version: '1.0' },
        runs: 2,
        succeeded: 1,
        failed: 1,
        other: 0,
        active: 0,
        sessions: 0,
        input: 20,
        output: 10,
        cache_read: 0,
        cache_write: 0,
        cost_usd: 0.2,
        duration_ms: 0,
        timed: 0,
        peak_memory: null,
        peak_pids: null,
      },
      {
        key: { cli_version: '2.0' },
        runs: 1,
        succeeded: 0,
        failed: 0,
        other: 0,
        active: 1,
        sessions: 0,
        input: 10,
        output: 5,
        cache_read: 0,
        cache_write: 0,
        cost_usd: 0.1,
        duration_ms: 0,
        timed: 0,
        peak_memory: null,
        peak_pids: null,
      },
      {
        key: { cli_version: null },
        runs: 1,
        succeeded: 0,
        failed: 0,
        other: 1,
        active: 0,
        sessions: 0,
        input: 10,
        output: 5,
        cache_read: 0,
        cache_write: 0,
        cost_usd: 0.1,
        duration_ms: 0,
        timed: 0,
        peak_memory: null,
        peak_pids: null,
      },
    ]);
    expect(groupRuns([run({}), run({ model: 'm2' })], ['model', 'status']).groups.map((g) => g.key)).toEqual([
      { model: 'm1', status: 'succeeded' },
      { model: 'm2', status: 'succeeded' },
    ]);
  });

  it('counts chat/controller sessions apart: an ended or idle session is no failure, a running one is active (VM-410)', () => {
    const stats = groupRuns(
      [
        run({ mode: 'dev' }),
        run({ mode: 'dev', status: 'failed' }),
        run({ mode: 'research', status: 'stopped' }),
        run({ mode: 'chat', status: 'stopped' }),
        run({ mode: 'controller', status: 'failed' }),
        run({ mode: 'controller', status: 'idle' }),
        run({ mode: 'chat', status: 'running' }),
      ],
      [],
    );
    expect(stats.groups[0]).toMatchObject({ runs: 7, succeeded: 1, failed: 1, other: 1, active: 1, sessions: 3 });
  });

  it('sums the duration of ended runs and groups by task, a run of two tasks counting in both (task VM-8)', () => {
    const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
    const stats = groupRuns(
      [
        run({ task_ids: ['T1'], started_at: at(0), ended_at: at(10) }),
        run({ task_ids: ['T1', 'T2'], status: 'failed', started_at: at(0), ended_at: at(4) }),
        run({ task_ids: ['T2'], status: 'running', started_at: at(0), ended_at: null }),
        run({ task_ids: [], started_at: null, ended_at: at(5), status: 'stopped' }),
      ],
      ['task_id'],
    );
    expect(stats.total).toBe(4);
    expect(stats.groups.map((g) => [g.key.task_id, g.runs, g.duration_ms / 60_000, g.timed])).toEqual([
      ['T1', 2, 14, 2],
      ['T2', 2, 4, 1],
      [null, 1, 0, 0],
    ]);
  });

  it('counts the tasks ended test runs verified or rejected per group (task VM-511)', () => {
    const id = (n: number) => `01M8A00000000000000000000${n}`;
    const stats = groupRuns(
      [
        run({ id: id(1), mode: 'test', model: 'sonnet' }),
        run({ id: id(2), mode: 'test', model: 'sonnet', status: 'failed' }),
        run({ id: id(3), mode: 'test', model: 'sonnet', status: 'running' }),
        run({ id: id(4), mode: 'test', model: 'opus' }),
        run({ id: id(5), mode: 'dev', model: 'dev-model' }),
      ],
      ['model'],
      new Map([
        [id(1), 1],
        [id(2), 4],
        [id(3), 9],
        [id(4), 16],
      ]),
    );
    const by = (m: string) => stats.groups.find((g) => g.key.model === m);
    // The running test run does not count yet.
    expect(by('sonnet')?.test_tasks).toEqual({ runs: 2, tasks: 5 });
    expect(by('opus')?.test_tasks).toEqual({ runs: 1, tasks: 16 });
    expect(by('dev-model')?.test_tasks).toBeUndefined();
  });

  it('counts unattended runs that ended within a minute and the limited ones (VM-1655)', () => {
    const at = (s: number) => new Date(Date.parse('2026-12-03T22:47:00.000Z') + s * 1000).toISOString();
    const timed = (over: Partial<Run>, start: number, end: number) =>
      run({ mode: 'dev', started_at: at(start), ended_at: at(end), ...over });
    const stats = groupRuns(
      [
        timed({ status: 'limited' }, 42, 50),
        timed({ status: 'limited' }, 43, 52),
        timed({ status: 'failed' }, 0, 20),
        timed({ status: 'limited' }, 0, 600),
        timed({ status: 'succeeded' }, 0, 1800),
        timed({ mode: 'chat', status: 'stopped' }, 0, 5),
        run({ mode: 'dev', status: 'running', started_at: at(0) }),
      ],
      [],
    );
    expect(stats.groups[0]?.quick_ends).toEqual({ runs: 3, limited: 2 });
  });

  it('counts a work run kept on its usage limit as active, not as ended without success (VM-2502)', () => {
    const kept = { status: 'idle', started_at: '2026-12-20T08:00:00.000Z', ended_at: null } as const;
    const stats = groupRuns([run({ mode: 'dev', ...kept }), run({ mode: 'test', ...kept }), run({ mode: 'dev' })], []);
    expect(stats.groups[0]).toMatchObject({ runs: 3, succeeded: 1, other: 0, active: 2, sessions: 0, timed: 0 });
  });

  it('times a resumed work run from its first start, a resumed session from its last (VM-2502)', () => {
    const resumed = {
      first: '2026-12-20T08:00:00.000Z',
      started_at: '2026-12-20T13:00:00.000Z',
      ended_at: '2026-12-20T13:00:40.000Z',
    };
    const [work] = groupRuns([run({ mode: 'dev', ...resumed })], []).groups;
    expect(work).toMatchObject({ succeeded: 1, timed: 1, quick_ends: { runs: 0, limited: 0 } });
    expect(work?.duration_ms).toBe(5 * 3_600_000 + 40_000);
    const [chat] = groupRuns([run({ mode: 'chat', status: 'stopped', ...resumed })], []).groups;
    expect(chat).toMatchObject({ sessions: 1, duration_ms: 40_000, quick_ends: { runs: 0, limited: 0 } });
  });
});
