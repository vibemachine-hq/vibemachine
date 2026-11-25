import { EMPTY_RUN_STAMPS, type Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { canonicalJson, groupRuns, mcpStamp, stampHash } from './stamps.js';

const run = (over: Partial<Run> & { cli?: string | null }): Run =>
  ({
    id: '01M8A0000000000000000000AA',
    status: 'succeeded',
    model: 'm1',
    usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, cost_usd: 0.1 },
    ...over,
    stamps: { ...EMPTY_RUN_STAMPS, cli_version: over.cli ?? null },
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
        input: 20,
        output: 10,
        cost_usd: 0.2,
      },
      {
        key: { cli_version: '2.0' },
        runs: 1,
        succeeded: 0,
        failed: 0,
        other: 0,
        active: 1,
        input: 10,
        output: 5,
        cost_usd: 0.1,
      },
      {
        key: { cli_version: null },
        runs: 1,
        succeeded: 0,
        failed: 0,
        other: 1,
        active: 0,
        input: 10,
        output: 5,
        cost_usd: 0.1,
      },
    ]);
    expect(groupRuns([run({}), run({ model: 'm2' })], ['model', 'status']).groups.map((g) => g.key)).toEqual([
      { model: 'm1', status: 'succeeded' },
      { model: 'm2', status: 'succeeded' },
    ]);
  });
});
