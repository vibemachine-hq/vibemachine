import { ApiError } from '@vibem/shared/light';
import { deprecationWarnings, helpOf, overview, parseCommand, UsageError, usageOf, type Command } from './command.js';
import { loadAllCommands, loadCommandsFor } from './commands/registry.js';
import { Context, describeError, OwnerApplied, TAKEN_EXIT } from './context.js';
import type { CliIO } from './io.js';
import { clean } from './output.js';
import { closest, didYouMean, groupOf, resolveCommand } from './resolve.js';
import { loadSettings } from './settings.js';

export type { CliIO } from './io.js';

/**
 * Runs one CLI invocation and returns the exit code: 0 ok, 1 error from the master or the network, 2 usage error.
 * Separated from bin.ts so tests can run it in-process with a fake IO. Without `given` commands only the modules
 * the line can name are loaded (VM-1127: `commands/registry.ts`); help and unknown commands load all of them.
 */
export async function main(argv: readonly string[], io: CliIO, given?: readonly Command[]): Promise<number> {
  const all = async (): Promise<readonly Command[]> => given ?? (await loadAllCommands());
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    for (const l of overview(await all())) io.out(l);
    return 0;
  }
  if (argv[0] === 'help') {
    const commands = await all();
    // `vibem help <command>` = its help; `vibem help <group>` = the group's commands (task VM-807).
    const rest = argv.slice(1);
    const target = rest.length > 0 ? resolveCommand(commands, rest).command : undefined;
    const group = target ? undefined : groupOf(commands, resolveCommand(commands, rest).argv);
    const lines = target
      ? withSubcommands(target, commands)
      : group
        ? groupHelp(group.words, group.commands)
        : overview(commands);
    for (const l of lines) {
      io.out(l);
    }
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-V') argv = ['version', ...argv.slice(1)];
  const commands = given ?? (await loadCommandsFor(argv));
  const resolved = resolveCommand(commands, argv);
  const command = resolved.command;
  if (!command) {
    // Suggestions and group listings look at every command.
    const full = await all();
    return unknownCommand(io, full, resolveCommand(full, argv).argv);
  }
  argv = resolved.argv;
  try {
    const parsed = parseCommand(command, argv.slice(command.path.length));
    if (parsed.values.help === true) {
      for (const l of withSubcommands(command, commands)) io.out(l);
      return 0;
    }
    // Deprecated commands and options warn on stderr (task VM-862): stdout and --json stay clean for scripts.
    for (const w of deprecationWarnings(parsed)) io.err(w);
    // Options accepted and ignored say so (VM-1768: `-p` on a command without projects).
    for (const n of parsed.notes ?? []) io.err(n);
    const api = typeof parsed.values.api === 'string' ? parsed.values.api : undefined;
    const settings = await loadSettings(io, api);
    const ctx = new Context(io, settings, command, parsed.values, parsed.args);
    return (await command.run(ctx)) ?? 0;
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(clean(`vibem: ${err.message}`));
      io.err(`usage: ${usageOf(err.command ?? command)}`);
      return 2;
    }
    if (err instanceof OwnerApplied) {
      io.err(clean(`vibem: ${err.message}`));
      return 0;
    }
    if (err instanceof ApiError) {
      for (const l of describeError(err)) io.err(clean(l));
      // Another run holds the task (VM-1893): its own exit code, so a script (`vibem task start X && …`) stops.
      return err.code === 'taken_by_run' ? TAKEN_EXIT : 1;
    }
    io.err(clean(`vibem: ${(err as Error).message ?? String(err)}`));
    return 1;
  }
}

/** A command's help, plus the commands under it when it is also a group (`vibem history --help`, task VM-807). */
function withSubcommands(command: Command, commands: readonly Command[]): string[] {
  const n = command.path.length;
  const subs = commands.filter((c) => c.path.length > n && command.path.every((w, i) => c.path[i] === w));
  return subs.length > 0 ? [...helpOf(command), '', 'commands:', ...overview(subs).slice(2)] : helpOf(command);
}

/** `usage: vibem node token <command>` and the group's commands (task VM-807). */
function groupHelp(words: readonly string[], group: readonly Command[]): string[] {
  return [
    `usage: vibem ${words.join(' ')} <command> [options]   (vibem ${words.join(' ')} <command> --help for details)`,
    '',
    ...overview(group).slice(2),
  ];
}

/**
 * No command matched (task VM-807): a bare group (`vibem lane`, `vibem lane --help`) prints its commands and exits 0;
 * an unknown subcommand or command names the closest ones and exits 2.
 */
function unknownCommand(io: CliIO, commands: readonly Command[], argv: readonly string[]): number {
  const group = groupOf(commands, argv);
  if (group) {
    const rest = argv.slice(group.words.length);
    if (group.next === undefined && rest.every((a) => a === '--help' || a === '-h')) {
      for (const l of groupHelp(group.words, group.commands)) io.out(l);
      return 0;
    }
    const subs = group.commands.map((c) => c.path[group.words.length]!);
    const what = group.next === undefined ? 'missing subcommand' : `unknown subcommand ${group.next}`;
    const hint = group.next === undefined ? '' : didYouMean(closest(group.next, subs));
    io.err(`vibem ${group.words.join(' ')}: ${what}${hint}`);
    for (const l of overview(group.commands).slice(2)) io.err(l);
    return 2;
  }
  const word = argv[0] ?? '';
  const firsts = commands.map((c) => c.path[0]!);
  io.err(`vibem: unknown command ${word}${didYouMean(closest(word, firsts))} (vibem help lists the commands)`);
  return 2;
}
