// Gemini runs (VM-1155): only nodes that speak protocol 40 take them; gemini model names belong to gemini.
import { modelProvider, PROTOCOL_VERSION } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { harnessRefusal, OPENCODE_RUN_PROTOCOL } from './service.js';

describe('gemini runs (VM-1155)', () => {
  it('an older node is refused for gemini runs, never for claude/codex ones; an unknown protocol is not checked', () => {
    expect(OPENCODE_RUN_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
    expect(harnessRefusal('gemini', 39)).toBe('node protocol 39 cannot run gemini (needs 40: update the node)');
    expect(harnessRefusal('gemini', 40)).toBeNull();
    expect(harnessRefusal('gemini', undefined)).toBeNull();
    expect(harnessRefusal('claude', 39)).toBeNull();
  });

  it('gemini model names (bare or opencode-style) belong to gemini', () => {
    expect(modelProvider('gemini-4-hydrogen')).toBe('gemini');
    expect(modelProvider('google/gemini-3.5-flash-lite')).toBe('gemini');
    expect(modelProvider('gpt-6-luna')).toBe('codex');
    expect(modelProvider('my-local-model')).toBeNull();
  });
});
