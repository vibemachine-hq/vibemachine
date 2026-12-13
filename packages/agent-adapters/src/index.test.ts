import { describe, expect, it } from 'vitest';
import { isProvider, PROVIDERS } from './index.js';

describe('agent-adapters smoke', () => {
  it('knows the v1 providers', () => {
    expect(PROVIDERS).toEqual(['claude', 'codex']);
    expect(isProvider('codex')).toBe(true);
    expect(isProvider('opencode')).toBe(false);
  });
});
