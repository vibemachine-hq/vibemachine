// Claude Code on OpenRouter's Anthropic API (task VM-1316): model mapping and the session env.
import type { AgentRunSpec } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter, openrouterClaudeModel, openrouterClaudeSpec, OPENROUTER_CLAUDE_ENV } from './index.js';

const spec = (over: Partial<AgentRunSpec> = {}): AgentRunSpec => ({
  runId: 'r1',
  prompt: 'Fix the bug.',
  model: 'openrouter/anthropic/claude-sonnet-5.5',
  effort: 'high',
  cwd: '/workspace',
  ...over,
});

describe('Claude Code on OpenRouter (VM-1316)', () => {
  it('maps OpenRouter anthropic ids to the name Claude Code sends; other models are refused', () => {
    expect(openrouterClaudeModel('openrouter/anthropic/claude-sonnet-5.5')).toBe('claude-sonnet-5.5');
    expect(openrouterClaudeModel('anthropic/claude-opus-5.5')).toBe('claude-opus-5.5');
    expect(() => openrouterClaudeModel('openrouter/openai/gpt-6-luna')).toThrow(/anthropic\/\* models only/);
    expect(() => openrouterClaudeModel('claude-sonnet-5.5')).toThrow();
  });

  it("Claude Code's command: the mapped model, OpenRouter as the base URL, no Anthropic key", () => {
    const cmd = new ClaudeCodeAdapter().command(
      openrouterClaudeSpec(spec({ env: { FOO: '1', ANTHROPIC_API_KEY: 'x' } })),
    );
    expect(cmd.argv[0]).toBe('claude');
    expect(cmd.argv).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5.5']));
    expect(cmd.env).toMatchObject({ FOO: '1', ...OPENROUTER_CLAUDE_ENV });
    expect(cmd.env.ANTHROPIC_BASE_URL).toBe('https://openrouter.ai/api');
    expect(cmd.env.ANTHROPIC_API_KEY).toBe('');
    // The key itself is never part of the command (it travels with the session secrets).
    expect(cmd.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
  });
});
