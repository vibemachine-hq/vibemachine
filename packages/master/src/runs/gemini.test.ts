// Gemini runs (VM-1155): only nodes that speak protocol 40 take them; gemini model names belong to gemini.
import { mcpServesProvider, modelProvider, PROTOCOL_VERSION } from '@vibem/shared';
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

  it('MCP servers (VM-1156): the providers list picks between Claude and Codex; gemini takes every server', () => {
    expect(mcpServesProvider(['claude'], 'codex')).toBe(false);
    expect(mcpServesProvider(['claude', 'codex'], 'claude')).toBe(true);
    expect(mcpServesProvider(['codex'], 'gemini')).toBe(true);
    expect(mcpServesProvider([], 'gemini')).toBe(true);
  });
});
