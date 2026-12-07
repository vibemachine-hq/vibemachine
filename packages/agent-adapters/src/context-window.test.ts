// Fallback context windows (task VM-78): per provider, unknown providers have none.
import { describe, expect, it } from 'vitest';
import { contextWindowOf } from './context-window.js';

describe('contextWindowOf', () => {
  it('knows a default per provider and none for others', () => {
    expect(contextWindowOf('claude', 'claude-opus-5-5')).toBe(200_000);
    expect(contextWindowOf('codex', 'gpt-5.5-codex')).toBe(272_000);
    expect(contextWindowOf('fake', 'x')).toBeNull();
    // Gemini 4 (VM-1168): 1M; Flash-Lite's window is not published, so none.
    expect(contextWindowOf('gemini', 'gemini-4-neon')).toBe(1_000_000);
    expect(contextWindowOf('gemini', 'google/gemini-4-hydrogen')).toBe(1_000_000);
    expect(contextWindowOf('gemini', 'gemini-3.5-flash-lite')).toBeNull();
  });
});
