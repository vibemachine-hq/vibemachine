import { CLI_NAME, VERSION } from '@vibem/shared';

/** Entry point of the CLI, separated from bin.ts so it can be tested. Returns the exit code. */
export function main(argv: readonly string[], out: (line: string) => void = console.log): number {
  if (argv.includes('--version') || argv.includes('-V')) {
    out(VERSION);
    return 0;
  }
  out(`usage: ${CLI_NAME} <resource> <action> [options]`);
  return argv.length === 0 || argv.includes('--help') || argv.includes('-h') ? 0 : 1;
}
