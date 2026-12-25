// Typing a day of the custom period (VM-2549).
import { describe, expect, it } from 'vitest';
import { typedDay } from './DayField.js';

describe('typedDay (VM-2549)', () => {
  it('takes a whole day over, not an incomplete, half-typed or unchanged one', () => {
    expect(typedDay('2026-11-05', '2026-12-18')).toBe('2026-11-05');
    expect(typedDay('2026-12-18', '2026-12-18')).toBeNull();
    // A part is missing: the browser gives an empty value.
    expect(typedDay('', '2026-12-18')).toBeNull();
    // The year after its first keys: 0002, 0020, 0202.
    for (const y of ['0002', '0020', '0202']) expect(typedDay(`${y}-11-05`, '2026-12-18')).toBeNull();
  });
});
