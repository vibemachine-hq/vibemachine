/**
 * Claude Code as the harness of OpenRouter's Anthropic models (task VM-1316, VM-823 proposal §5.1): an openrouter run
 * of an `anthropic/*` model whose integration says `harness: claude` runs `ClaudeCodeAdapter` against OpenRouter's
 * Anthropic-compatible API (OpenRouter's Claude Code guide): `ANTHROPIC_BASE_URL=https://openrouter.ai/api`, the key as
 * `ANTHROPIC_AUTH_TOKEN` (a Bearer token; the node copies it from the session's `OPENROUTER_API_KEY` secret) and
 * `ANTHROPIC_API_KEY` empty, so Claude Code neither uses nor asks for an Anthropic key. Nonessential traffic (update
 * checks, telemetry to Anthropic) is off: the run's egress allows openrouter.ai, not Anthropic's hosts.
 */
import type { AgentRunSpec } from '@vibem/shared';

/** OpenRouter's Anthropic-compatible API (same value as `OPENROUTER_ANTHROPIC_BASE_URL` in `@vibem/shared`). */
export const OPENROUTER_ANTHROPIC_URL = 'https://openrouter.ai/api';

/** Env of a Claude Code session on OpenRouter, without the key (that one travels with the session secrets). */
export const OPENROUTER_CLAUDE_ENV: Readonly<Record<string, string>> = {
  ANTHROPIC_BASE_URL: OPENROUTER_ANTHROPIC_URL,
  ANTHROPIC_API_KEY: '',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/**
 * The model as Claude Code names it on OpenRouter: the OpenRouter id without `openrouter/` and `anthropic/`
 * (`openrouter/anthropic/claude-sonnet-5.5` → `claude-sonnet-5.5`); OpenRouter maps Anthropic's model names itself.
 */
export function openrouterClaudeModel(model: string): string {
  const m = /^(?:openrouter\/)?anthropic\/([^/]+)$/.exec(model.trim());
  if (!m) throw new Error(`Claude Code on OpenRouter runs anthropic/* models only, not ${model}`);
  return m[1]!;
}

/** A run spec for `ClaudeCodeAdapter` on OpenRouter: the mapped model and {@link OPENROUTER_CLAUDE_ENV}. */
export function openrouterClaudeSpec(spec: AgentRunSpec): AgentRunSpec {
  return { ...spec, model: openrouterClaudeModel(spec.model), env: { ...spec.env, ...OPENROUTER_CLAUDE_ENV } };
}
