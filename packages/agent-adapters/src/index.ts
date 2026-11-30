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
export {
  checkConformance,
  formatDrift,
  CLAUDE_OUTPUT_SCHEMA,
  CODEX_OUTPUT_SCHEMA,
  OUTPUT_SCHEMAS,
  type ConformanceReport,
  type DriftIssue,
  type DriftKind,
  type FieldSpec,
  type NestedSchema,
  type OutputSchema,
  type ShapeSchema,
} from './conformance.js';
export { contextWindowOf } from './context-window.js';
