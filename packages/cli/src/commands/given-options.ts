// Options that count only together with another one (VM-2385): refused with exit 2 instead of dropped without a word.
import { UsageError } from '../command.js';
import type { Context } from '../context.js';

/** Which of the options `names` the command line has. */
export const givenOptions = (ctx: Context, names: readonly string[]): string[] =>
  names.filter((n) => ctx.str(n) !== undefined || ctx.flag(n) || ctx.strs(n).length > 0);

const dashed = (names: readonly string[]) => names.map((n) => `--${n}`).join(', ');

/** Refuses the given ones of `names`: `--kind: only with --group-by`. */
export function refuseOptions(ctx: Context, names: readonly string[], why: string): void {
  const given = givenOptions(ctx, names);
  if (given.length) throw new UsageError(`${dashed(given)}: ${why}`, ctx.command);
}

/**
 * The options of a schedule's or automation's action (`takes`: per `--do <action>` the options it reads): none without
 * `--do`, and only those of the chosen action.
 */
export function checkActionOptions(ctx: Context, takes: Readonly<Record<string, readonly string[]>>): void {
  const all = [...new Set(Object.values(takes).flat())];
  const kind = ctx.str('do');
  if (kind === undefined) return refuseOptions(ctx, all, 'only with --do <action>, which replaces the whole action');
  const mine = takes[kind] ?? [];
  refuseOptions(
    ctx,
    all.filter((n) => !mine.includes(n)),
    mine.length ? `not used by --do ${kind} (it takes ${dashed(mine)})` : `not used by --do ${kind}`,
  );
}
