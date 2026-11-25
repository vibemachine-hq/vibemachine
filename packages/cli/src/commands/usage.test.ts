import { describe, expect, it } from 'vitest';
import { formatCost } from './usage.js';

describe('vibem usage cost column (task 223)', () => {
  it('prints n/a for unknown cost instead of $0, and says how many records are unpriced', () => {
    expect(formatCost({ cost_usd: 0.0017, unpriced: 0 })).toBe('$0.0017');
    expect(formatCost({ cost_usd: 0, unpriced: 0 })).toBe('$0.0000');
    expect(formatCost({ cost_usd: 0, unpriced: 3 })).toBe('cost n/a');
    expect(formatCost({ cost_usd: 12.5, unpriced: 2 })).toBe('$12.50 (excl. 2 unpriced)');
  });
});
