export const PROVIDERS = ['claude', 'codex'] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

export { ClaudeCodeAdapter, CLAUDE_EFFORT_LEVELS, type ClaudeAdapterOptions } from './claude.js';
export { CodexAdapter, CODEX_EFFORT_LEVELS, type CodexAdapterOptions } from './codex.js';
export { isAuthFailure, limitFromText, resetFromText, type TextLimit } from './limits.js';
export { renderMcpConfig, type McpServerSpec, type RenderedMcpConfig } from './mcp.js';
export { estimateCostUsd, priceOf, PRICES, PRICE_TABLE_VERSION } from './pricing.js';
