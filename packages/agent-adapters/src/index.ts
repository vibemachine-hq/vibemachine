export const PROVIDERS = ['claude', 'codex'] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

export { ClaudeCodeAdapter, CLAUDE_EFFORT_LEVELS, type ClaudeAdapterOptions } from './claude.js';
export { resetFromText } from './limits.js';
