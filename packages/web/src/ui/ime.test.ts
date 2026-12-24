// Keys of an input method (VM-2651).
import { describe, expect, it } from 'vitest';
import { isImeKey } from './ime.js';

describe('isImeKey', () => {
  it('knows a composing key of a DOM or React event, and the Enter Safari reports after the composition', () => {
    expect(isImeKey({ isComposing: true, keyCode: 229 })).toBe(true);
    expect(isImeKey({ keyCode: 13, nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeKey({ keyCode: 229, nativeEvent: { isComposing: false } })).toBe(true);
    expect(isImeKey({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });

  it('leaves a plain key alone', () => {
    expect(isImeKey({ keyCode: 13, isComposing: false, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
    expect(isImeKey({})).toBe(false);
  });
});
