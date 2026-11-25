#!/usr/bin/env node
/**
 * Entry of the mock provider CLIs (SPEC §17.31, task 216): `node mock-cli.mjs <claude|codex> [args…]`. The installed
 * launchers (`install.mjs`) call it with the provider name; plain Node 22, no build step. The scenario comes from
 * `VIBEM_MOCK_SCENARIO` (see README.md).
 */
import { runClaude } from './claude.mjs';
import { runCodex } from './codex.mjs';

const [provider, ...args] = process.argv.slice(2);
let code;
try {
  if (provider === 'claude') code = await runClaude(args);
  else if (provider === 'codex') code = await runCodex(args);
  else {
    process.stderr.write('usage: mock-cli.mjs <claude|codex> [args...]\n');
    code = 2;
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  code = 1;
}
// Let stdout drain instead of process.exit(): huge lines must arrive whole.
process.exitCode = code;
