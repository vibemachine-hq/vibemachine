// What the user meant (task VM-807): aliases for the commands controllers guess, the command group a line names, and
// did-you-mean suggestions. Aliases are conveniences kept on purpose (docs/COMPATIBILITY.md), not deprecations.
import { findCommand, type Command } from './command.js';

export { closest, didYouMean, editDistance } from './suggest.js';

/** Leading words → the real command words; the longest match wins, and only when it finds a longer command. */
export const COMMAND_ALIASES: readonly { from: readonly string[]; to: readonly string[] }[] = [
  { from: ['scheduler', 'status'], to: ['run', 'scheduler'] },
  { from: ['scheduler'], to: ['run', 'scheduler'] },
  { from: ['nodes'], to: ['node'] },
  { from: ['tasks'], to: ['task'] },
  { from: ['runs'], to: ['run'] },
  { from: ['pause'], to: ['pause-point'] },
  { from: ['revert'], to: ['history', 'revert'] },
  { from: ['health'], to: ['status'] },
  { from: ['run', 'transcript'], to: ['run', 'log'] },
  // VM-1768: guesses from controller and run transcripts.
  { from: ['account', 'limits'], to: ['usage', 'limits'] },
  { from: ['account', 'usage'], to: ['usage', 'limits'] },
  { from: ['task', 'edit'], to: ['task', 'set'] },
  { from: ['task', 'update'], to: ['task', 'set'] },
  { from: ['task', 'search'], to: ['search', '--type', 'task'] },
  { from: ['memory', 'search'], to: ['search', '--type', 'memory'] },
  { from: ['inbox', 'search'], to: ['search', '--type', 'inbox'] },
];

const startsWith = (path: readonly string[], prefix: readonly string[]) => prefix.every((w, i) => path[i] === w);

/** The words before the first option or `--`. */
function leadingWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (const a of argv) {
    if (a.startsWith('-')) break;
    out.push(a);
  }
  return out;
}

/** `argv` with aliases applied: a command alias at the start, then `list` → `ls` where the group has an `ls`. */
function aliased(commands: readonly Command[], argv: readonly string[]): string[] {
  let out = [...argv];
  const alias = [...COMMAND_ALIASES].sort((a, b) => b.from.length - a.from.length).find((a) => startsWith(out, a.from));
  if (alias) out = [...alias.to, ...out.slice(alias.from.length)];
  const words = leadingWords(out);
  words.forEach((w, i) => {
    const prefix = [...words.slice(0, i), 'ls'];
    if (w === 'list' && commands.some((c) => startsWith(c.path, prefix))) out[i] = 'ls';
  });
  return out;
}

/** The command a line names, aliases included (an alias never shadows a real command of the same length). */
export function resolveCommand(
  commands: readonly Command[],
  argv: readonly string[],
): { command: Command | undefined; argv: readonly string[] } {
  const direct = findCommand(commands, argv);
  const alt = aliased(commands, argv);
  const viaAlias = findCommand(commands, alt);
  if (viaAlias && (!direct || viaAlias.path.length > direct.path.length)) return { command: viaAlias, argv: alt };
  if (direct) return { command: direct, argv };
  return { command: undefined, argv: alt };
}

/** The longest leading word sequence some command paths extend (`['node', 'token']`), and the commands under it. */
export function groupOf(
  commands: readonly Command[],
  argv: readonly string[],
): { words: string[]; commands: Command[]; next: string | undefined } | undefined {
  const words = leadingWords(argv);
  for (let k = words.length; k > 0; k--) {
    const prefix = words.slice(0, k);
    const group = commands.filter((c) => c.path.length > k && startsWith(c.path, prefix));
    if (group.length > 0) return { words: prefix, commands: group, next: words[k] };
  }
  return undefined;
}
