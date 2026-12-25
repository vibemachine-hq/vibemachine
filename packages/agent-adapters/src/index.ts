export const PROVIDERS = ['claude', 'codex'] as const;
export type Provider = (typeof PROVIDERS)[number];

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (PROVIDERS as readonly string[]).includes(value);
}

/**
 * Agent CLIs ("harnesses", task VM-1153): the adapters. A provider maps to the harness that runs its models (VM-823
 * proposal §5.1): Claude and Codex run their own CLIs, a local Ollama through Claude Code against its `/v1/messages`.
 * (The opencode harness of Gemini and OpenRouter was removed with them, VM-1726.)
 */
export const HARNESSES = ['claude', 'codex'] as const;
export type Harness = (typeof HARNESSES)[number];

export const HARNESS_OF: Readonly<Record<string, Harness>> = {
  claude: 'claude',
  codex: 'codex',
  ollama: 'claude',
};

/** The harness of a provider; undefined for an unknown one. */
export function harnessOf(provider: string): Harness | undefined {
  return Object.hasOwn(HARNESS_OF, provider) ? HARNESS_OF[provider] : undefined;
}

export { ClaudeCodeAdapter, CLAUDE_EFFORT_LEVELS, type ClaudeAdapterOptions } from './claude.js';
export { CodexAdapter, CODEX_EFFORT_LEVELS, codexUsage, type CodexAdapterOptions } from './codex.js';
export { isAuthFailure, isShortThrottle, limitFromText, resetFromText, type TextLimit } from './limits.js';
export { renderMcpConfig, type McpFormat, type McpServerSpec, type RenderedMcpConfig } from './mcp.js';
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
