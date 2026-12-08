// Gemini runs (VM-1155): only nodes that speak protocol 41 take them; gemini model names belong to gemini.
import { mcpServesProvider, modelProvider, PROTOCOL_VERSION } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { harnessRefusal, OPENCODE_RUN_PROTOCOL, OPENROUTER_RUN_PROTOCOL } from './service.js';

describe('gemini runs (VM-1155)', () => {
  it('an older node is refused for gemini runs, never for claude/codex ones; an unknown protocol is not checked', () => {
    expect(OPENCODE_RUN_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
    expect(harnessRefusal('gemini', 40)).toBe('node protocol 40 cannot run gemini (needs 41: update the node)');
    expect(harnessRefusal('gemini', 41)).toBeNull();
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

  it('openrouter (VM-1313, VM-1314): protocol 45 nodes only (routing); openrouter/ ids belong to openrouter', () => {
    expect(OPENROUTER_RUN_PROTOCOL).toBeLessThanOrEqual(PROTOCOL_VERSION);
    expect(harnessRefusal('openrouter', 44)).toBe('node protocol 44 cannot run openrouter (needs 45: update the node)');
    expect(harnessRefusal('openrouter', 45)).toBeNull();
    expect(harnessRefusal('gemini', 43)).toBeNull();
    expect(modelProvider('openrouter/anthropic/claude-sonnet-5.5')).toBe('openrouter');
    expect(modelProvider('openrouter/openai/gpt-6-luna')).toBe('openrouter');
    // A bare vendor/model id is not claimed by any provider (taken as it is).
    expect(modelProvider('anthropic/claude-sonnet-5.5')).toBeNull();
  });
});
