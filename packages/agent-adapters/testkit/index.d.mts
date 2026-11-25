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
  turns: MockTurn[];
}

export function loadScenario(ref: string | undefined, baseDir?: string): { id: string; scenario: MockScenario };
export function parseScenario(text: string, where?: string): MockScenario;
export const SCENARIO_DIR: string;
export const DEFAULT_SCENARIO: string;
export const CLAUDE_MOCK_VERSION: string;
export const CODEX_MOCK_VERSION: string;
/** Path of the CLI entry: `node <MOCK_CLI> <claude|codex> …`. */
export const MOCK_CLI: string;
