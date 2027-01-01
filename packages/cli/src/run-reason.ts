import { UsageError } from './command.js';
import type { Context } from './context.js';

/** `-m` of the small own actions of a run (VM-3161): every use is recorded with its reason. */
export const reasonOpt = {
  type: 'string',
  short: 'm',
  value: '<why>',
  description: 'why, at least 10 characters (required; kept in the activity log)',
} as const;

export function reasonArg(ctx: Context): string {
  const reason = ctx.str('message')?.trim();
  if (!reason) throw new UsageError('say why with -m "<reason>"', ctx.command);
  return reason;
}

/** The run a command acts for. */
export function ownRun(ctx: Context): string {
  const id = ctx.io.env.VIBEM_RUN_ID;
  if (!id) throw new UsageError('only inside a run ($VIBEM_RUN_ID)', ctx.command);
  return id;
}
