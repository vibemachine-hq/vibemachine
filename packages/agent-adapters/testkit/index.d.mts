/** Types of the provider test kit (index.mjs). */
export type MockTool = 'claude' | 'codex';

export interface InstallMockToolsOptions {
  /** Launchers to write (default both). */
  tools?: MockTool[];
  /** Default scenario baked into the launchers (`VIBEM_MOCK_SCENARIO` still wins). */
  scenario?: string;
}

/** Copies the kit into `<prefix>/lib/vibem-mock` and writes `<prefix>/bin/<tool>` launchers. */
export function installMockTools(
  prefix: string,
  opts?: InstallMockToolsOptions,
): { prefix: string; bin: Partial<Record<MockTool, string>> };

export interface MockStep {
  type: string;
  [key: string]: unknown;
}
export interface MockTurn {
  match?: RegExp;
  steps: MockStep[];
  usage?: Record<string, number>;
  result?: string;
}
export interface MockScenario {
  name: string;
  model?: string;
  sessionId?: string;
  /** Workspace files a new session starts with (relative path → content; existing files are kept). */
  files?: Record<string, string>;
  turns: MockTurn[];
}

export function loadScenario(ref: string | undefined, baseDir?: string): { id: string; scenario: MockScenario };
export function parseScenario(text: string, where?: string): MockScenario;
export const SCENARIO_DIR: string;
export const DEFAULT_SCENARIO: string;
/** A `delay` step's wait in ms: `ms` × `VIBEM_MOCK_TIME_SCALE` (default 1; VM-1495). */
export function delayMs(ms: number, env?: Record<string, string | undefined>): number;
export const CLAUDE_MOCK_VERSION: string;
export const CODEX_MOCK_VERSION: string;
/** Path of the CLI entry: `node <MOCK_CLI> <claude|codex> …`. */
export const MOCK_CLI: string;

export interface RecordOptions {
  /** The session's working directory (Claude: default from `system/init`; Codex: default `/workspace`). */
  cwd?: string;
  /** Scenario name (default `recorded-<provider>`). */
  name?: string;
}
/** Scenario (DSL form, ready for YAML) of a recorded Claude stream-json / Codex `exec --json` transcript (task 217). */
export function recordScenario(
  provider: MockTool,
  transcript: string | readonly string[],
  opts?: RecordOptions,
): Record<string, unknown>;
/** The scenario as YAML with a header naming its source. */
export function scenarioYaml(scenario: Record<string, unknown>, source?: string): string;
/**
 * The comparable essence of a transcript (event order, texts, tool calls and results, failures, token usage); ids,
 * timestamps, durations, costs and informational events dropped, paths below `cwd` as `<cwd>/…`.
 */
export function normaliseTranscript(
  provider: MockTool,
  transcript: string | readonly string[],
  opts?: { cwd?: string | readonly string[] },
): Record<string, unknown>[];
/** `bash -lc 'cmd'` (any shell path) → `cmd`. */
export function unwrapShell(command: string): string;
