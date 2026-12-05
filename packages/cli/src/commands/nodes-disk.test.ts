// `vibem node show` disk line (VM-757): percentages without a space, like the rest of the app.
import type { Node } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { diskLine } from './nodes.js';

const node = (disk: Record<string, unknown>) =>
  ({ effective_resources: { disk } }) as unknown as Pick<Node, 'effective_resources'>;

describe('node disk line (VM-757)', () => {
  it('used share and host free space as 12% and 35%', () => {
    expect(
      diskLine(
        node({ used_mb: 1234, budget_mb: 10240, used_pct: 12, host_free_pct: 35, pressure: true, below_floor: false }),
      ),
    ).toBe('1234 of 10240 MB (12%), host 35% free · not accepting runs (disk pressure)');
    expect(diskLine(node({ used_mb: null, host_free_pct: null }))).toBeUndefined();
  });
});
