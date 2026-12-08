// `vibem node show` memory line (VM-1311): reserved vs counted memory and the placement mode.
import type { Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryCountedLine } from './nodes.js';

const node = (memory: NonNullable<Node['runs_resources']>['memory']) =>
  ({ runs_resources: { active_runs: 4, requested: {}, runs: [], memory } }) as unknown as Pick<Node, 'runs_resources'>;

describe('memoryCountedLine (VM-1311)', () => {
  const base = { reserved_mb: 12288, measured: 4, fallback: null };
  it('says the mode and what placement counts', () => {
    expect(memoryCountedLine(node({ ...base, mode: 'used', counted_mb: 2048, used_mb: 864, headroom_pct: 30 }))).toBe(
      'reserved 12288 MB, counted 2048 MB (used mode: peak 864 MB + 30 %)',
    );
    expect(
      memoryCountedLine(node({ ...base, mode: 'reserved', counted_mb: 12288, used_mb: 864, headroom_pct: null })),
    ).toBe('reserved 12288 MB, counted 12288 MB (reserved mode)');
    expect(
      memoryCountedLine(
        node({
          ...base,
          mode: 'reserved',
          fallback: 'OOM kill of run R',
          counted_mb: 12288,
          used_mb: 864,
          headroom_pct: null,
        }),
      ),
    ).toBe('reserved 12288 MB, counted 12288 MB (reserved: OOM kill of run R)');
    expect(memoryCountedLine(node(undefined))).toBeUndefined();
  });
});
