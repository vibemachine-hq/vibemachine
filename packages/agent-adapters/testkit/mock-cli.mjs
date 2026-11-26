#!/usr/bin/env node
/**
 * Entry of the mock provider CLIs (SPEC §17.31, task 216): `node mock-cli.mjs <claude|codex> [args…]`. The installed
 * launchers (`install.mjs`) call it with the provider name; plain Node 22, no build step. The scenario comes from
 * `VIBEM_MOCK_SCENARIO` (see README.md). `node mock-cli.mjs record --provider <claude|codex> [--cwd <dir>] [--name <n>]
 * <transcript.jsonl | ->` prints the scenario of a recorded session (task 217).
 */
import { readFileSync } from 'node:fs';
import { runClaude } from './claude.mjs';
import { runCodex } from './codex.mjs';
import { recordScenario, scenarioYaml } from './record.mjs';
import { parseArgs, one, readAllStdin } from './session.mjs';

const [provider, ...args] = process.argv.slice(2);
let code;
try {
  if (provider === 'claude') code = await runClaude(args);
  else if (provider === 'codex') code = await runCodex(args);
  else if (provider === 'record') code = await record(args);
  else {
    process.stderr.write(
      'usage: mock-cli.mjs <claude|codex> [args...]\n' +
        '       mock-cli.mjs record --provider <claude|codex> [--cwd <dir>] [--name <name>] <transcript.jsonl|->\n',
    );
    code = 2;
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  code = 1;
}
// Let stdout drain instead of process.exit(): huge lines must arrive whole.
process.exitCode = code;

/** `record`: transcript (file or stdin) → scenario YAML on stdout. */
async function record(argv) {
  const parsed = parseArgs(argv, {
    values: ['--provider', '--cwd', '--name'],
    flags: ['--help'],
    aliases: { '-h': '--help' },
  });
  const usage =
    'usage: mock-cli.mjs record --provider <claude|codex> [--cwd <dir>] [--name <name>] <transcript.jsonl|->\n';
  if (parsed.error || parsed.opts['--help'] || parsed.positional.length !== 1) {
    process.stderr.write(parsed.error ? `record: unknown option ${parsed.error}\n${usage}` : usage);
    return parsed.opts['--help'] ? 0 : 2;
  }
  const provider = one(parsed.opts['--provider']);
  if (provider !== 'claude' && provider !== 'codex') {
    process.stderr.write(`record: --provider claude|codex is required\n${usage}`);
    return 2;
  }
  const file = /** @type {string} */ (parsed.positional[0]);
  const text = file === '-' ? await readAllStdin() : readFileSync(file, 'utf8');
  const cwd = one(parsed.opts['--cwd']);
  const name = one(parsed.opts['--name']);
  const scenario = recordScenario(provider, text, { ...(cwd ? { cwd } : {}), ...(name ? { name } : {}) });
  process.stdout.write(scenarioYaml(scenario, file === '-' ? undefined : file.split('/').pop()));
  return 0;
}
