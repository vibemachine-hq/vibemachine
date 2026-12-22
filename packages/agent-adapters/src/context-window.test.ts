// Fallback context windows (task VM-78): per provider, unknown providers have none.
import { describe, expect, it } from 'vitest';
import { contextWindowOf } from './context-window.js';

describe('contextWindowOf', () => {
  it('knows a default per provider and none for others', () => {
    expect(contextWindowOf('claude', 'claude-opus-5-5')).toBe(200_000);
    expect(contextWindowOf('codex', 'gpt-5.5-codex')).toBe(272_000);
    expect(contextWindowOf('fake', 'x')).toBeNull();
  });

  it('knows the 1M window of Claude Opus 5.6 and Sonnet 5.6 (VM-2217)', () => {
    expect(contextWindowOf('claude', 'claude-opus-5-6')).toBe(1_000_000);
    expect(contextWindowOf('claude', 'claude-sonnet-5-6')).toBe(1_000_000);
  });
});
