/** Provider test kit (SPEC §17.31, task 216): mock `claude`/`codex` CLIs driven by YAML scenarios. */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export { delayMs } from './actions.mjs';
export { installMockTools } from './install.mjs';
export { loadScenario, parseScenario, SCENARIO_DIR, DEFAULT_SCENARIO } from './scenario.mjs';
export { CLAUDE_MOCK_VERSION } from './claude.mjs';
export { CODEX_MOCK_VERSION } from './codex.mjs';
export { recordScenario, scenarioYaml, normaliseTranscript, unwrapShell } from './record.mjs';

/** Path of the CLI entry: `node <MOCK_CLI> <claude|codex> …`. */
export const MOCK_CLI = join(dirname(fileURLToPath(import.meta.url)), 'mock-cli.mjs');
