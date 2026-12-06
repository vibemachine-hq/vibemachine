import { ApiError } from '@vibem/shared/light';
import {
  deprecationWarnings,
  findCommand,
  helpOf,
  overview,
  parseCommand,
  UsageError,
  usageOf,
  type Command,
} from './command.js';
import { COMMANDS } from './commands/index.js';
import { Context, describeError } from './context.js';
import type { CliIO } from './io.js';
import { loadSettings } from './settings.js';

export type { CliIO } from './io.js';
export { COMMANDS } from './commands/index.js';

/**
 * Runs one CLI invocation and returns the exit code: 0 ok, 1 error from the master or the network, 2 usage error.
 * Separated from bin.ts so tests can run it in-process with a fake IO.
 */
export async function main(
  argv: readonly string[],
  io: CliIO,
  commands: readonly Command[] = COMMANDS,
): Promise<number> {
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    const target = argv[0] === 'help' ? findCommand(commands, argv.slice(1)) : undefined;
    for (const l of target ? helpOf(target) : overview(commands)) io.out(l);
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-V') argv = ['version', ...argv.slice(1)];
  const command = findCommand(commands, argv);
  if (!command) {
    const group = commands.filter((c) => c.path[0] === argv[0]);
    if (group.length > 0) {
      io.err(`vibem ${argv[0]}: missing or unknown subcommand`);
      for (const l of overview(group).slice(2)) io.err(l);
    } else {
      io.err(`vibem: unknown command ${argv[0]} (vibem help lists the commands)`);
    }
    return 2;
  }
  try {
    const parsed = parseCommand(command, argv.slice(command.path.length));
    if (parsed.values.help === true) {
      for (const l of helpOf(command)) io.out(l);
      return 0;
    }
    // Deprecated commands and options warn on stderr (task VM-862): stdout and --json stay clean for scripts.
    for (const w of deprecationWarnings(parsed)) io.err(w);
    const api = typeof parsed.values.api === 'string' ? parsed.values.api : undefined;
    const settings = await loadSettings(io, api);
    const ctx = new Context(io, settings, command, parsed.values, parsed.args);
    return (await command.run(ctx)) ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`vibem: ${err.message}`);
      io.err(`usage: ${usageOf(err.command ?? command)}`);
      return 2;
    }
    if (err instanceof ApiError) {
      for (const l of describeError(err)) io.err(l);
      return 1;
    }
    io.err(`vibem: ${(err as Error).message ?? String(err)}`);
    return 1;
  }
}
