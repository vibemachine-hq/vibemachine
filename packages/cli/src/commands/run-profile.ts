// Run profile flags of `vibem task add|set` and `vibem lane open|set` (VM-1910): which account, model and effort run
// a task's or a lane's dev runs. Each `none` clears its field; a profile left with nothing set is cleared (null).
import type { RunProfile, RunProfileInput } from '@vibem/shared';
import { normalizeRunProfile } from '@vibem/shared/light';
import { UsageError, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';

/**
 * The flags. `modelFlag` is `model` for tasks and `run-model` for lanes, whose `--model` already is the lane's
 * preferred model (SPEC §17.35).
 */
export function runProfileOptions(modelFlag: 'model' | 'run-model', what: string): Record<string, OptionSpec> {
  return {
    account: {
      type: 'string',
      value: '<name|provider:claude|provider:codex>',
      description: `run profile: the account that runs ${what} (provider:<p> = any account of it; none clears)`,
    },
    [modelFlag]: {
      type: 'string',
      value: '<model>',
      description: `run profile: the model for ${what} (none clears)`,
    },
    effort: {
      type: 'string',
      value: '<effort>',
      description: `run profile: the effort for ${what}, one the provider accepts (none clears)`,
    },
    'allow-fallback': {
      type: 'boolean',
      description: 'run profile: a limited or unusable chosen account may fall back to another one',
    },
    'no-allow-fallback': { type: 'boolean', description: 'run profile: stay on the chosen account (default)' },
  };
}

type Edit = { account?: string | null; model?: string | null; effort?: string | null; allow_fallback?: boolean };

/** The profile edits given on the command line; undefined when no run profile flag is given. */
export function runProfileEdit(ctx: Context, modelFlag: 'model' | 'run-model'): Edit | undefined {
  const edit: Edit = {};
  const value = (flag: string): string | null | undefined => {
    const v = ctx.str(flag)?.trim();
    if (v === undefined) return undefined;
    if (v === '') throw new UsageError(`--${flag} needs a value (none clears it)`, ctx.command);
    return v === 'none' ? null : v;
  };
  const account = value('account');
  if (account !== undefined) edit.account = account;
  const model = value(modelFlag);
  if (model !== undefined) edit.model = model;
  const effort = value('effort');
  if (effort !== undefined) edit.effort = effort;
  if (ctx.flag('allow-fallback') && ctx.flag('no-allow-fallback')) {
    throw new UsageError('--allow-fallback or --no-allow-fallback', ctx.command);
  }
  if (ctx.flag('allow-fallback')) edit.allow_fallback = true;
  if (ctx.flag('no-allow-fallback')) edit.allow_fallback = false;
  return Object.keys(edit).length ? edit : undefined;
}

/** `current` with the edits applied; null when nothing is left set (clears the profile). */
export function applyRunProfileEdit(current: RunProfile | null | undefined, edit: Edit): RunProfile | null {
  const next: Record<string, unknown> = { ...(current ?? {}) };
  for (const [k, v] of Object.entries(edit)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }
  // The master validates the values (account, model, effort); the CLI only drops what is cleared.
  return normalizeRunProfile(next as RunProfileInput);
}

/** One line for `task show` / `lane show`: `account claude-a · model claude-opus-5-5 · effort high · may fall back`. */
export function runProfileText(p: RunProfile | null | undefined): string | undefined {
  if (!p) return undefined;
  const parts = [
    ...(p.account !== undefined ? [`account ${p.account}`] : []),
    ...(p.model !== undefined ? [`model ${p.model}`] : []),
    ...(p.effort !== undefined ? [`effort ${p.effort}`] : []),
    p.allow_fallback ? 'may fall back' : 'no fallback',
  ];
  return parts.join(' · ');
}
