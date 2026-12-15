import { describe, expect, it } from 'vitest';
import { rovingTabIndex, rovingTabIndexes, stepIndex } from './ariaKeys.js';

describe('ARIA keyboard models (VM-2053)', () => {
  it('arrow keys step through options, wrapping; Home/End jump; other keys are not ours', () => {
    expect(stepIndex(0, 3, 'ArrowDown', 'vertical')).toBe(1);
    expect(stepIndex(2, 3, 'ArrowDown', 'vertical')).toBe(0);
    expect(stepIndex(0, 3, 'ArrowUp', 'vertical')).toBe(2);
    expect(stepIndex(1, 3, 'Home', 'vertical')).toBe(0);
    expect(stepIndex(1, 3, 'End', 'vertical')).toBe(2);
    // A menu ignores the horizontal arrows; a tablist the vertical ones; a radiogroup takes both.
    expect(stepIndex(0, 3, 'ArrowRight', 'vertical')).toBeNull();
    expect(stepIndex(0, 3, 'ArrowDown', 'horizontal')).toBeNull();
    expect(stepIndex(0, 3, 'ArrowRight', 'both')).toBe(1);
    expect(stepIndex(0, 3, 'ArrowLeft', 'both')).toBe(2);
    expect(stepIndex(0, 3, 'Enter', 'both')).toBeNull();
    // Focus outside the items (a menu's button): down goes to the first, up to the last.
    expect(stepIndex(-1, 3, 'ArrowDown', 'vertical')).toBe(0);
    expect(stepIndex(-1, 3, 'ArrowUp', 'vertical')).toBe(2);
    expect(stepIndex(0, 0, 'ArrowDown', 'vertical')).toBeNull();
  });

  it('a group is one Tab stop: the selected enabled option, else the first enabled one', () => {
    expect(rovingTabIndexes([false, true, false])).toEqual([-1, 0, -1]);
    expect(rovingTabIndexes([false, false, false])).toEqual([0, -1, -1]);
    expect(rovingTabIndexes([false, false, true], [false, true, true])).toEqual([-1, -1, 0]);
    // The selected option is disabled: the first enabled one keeps the group reachable.
    expect(rovingTabIndexes([true, false, false], [false, true, true])).toEqual([-1, 0, -1]);
    expect(rovingTabIndex(['a', 'b', 'c'], 2, (x) => x === 'c')).toBe(0);
    expect(rovingTabIndex(['a', 'b', 'c'], 0, (x) => x === 'c')).toBe(-1);
  });
});
