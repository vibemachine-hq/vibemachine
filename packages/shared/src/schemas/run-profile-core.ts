/**
 * Run profile helpers without zod (VM-1910): `@vibem/shared/light` re-exports them for the CLI, whose bundle must not
 * load zod (task 227); the schema is in `run-profile.ts`.
 */
import type { Effort } from '../config/enums.js';

type Provider = 'claude' | 'codex';
const PROVIDER_NAMES: readonly Provider[] = ['claude', 'codex'];

/** A stored run profile (the shape of the `RunProfile` schema). */
export interface RunProfileShape {
  account?: string | undefined;
  model?: string | undefined;
  effort?: Effort | undefined;
  allow_fallback: boolean;
}
/** A run profile as written (`allow_fallback` optional). */
export type RunProfileShapeInput = Omit<RunProfileShape, 'allow_fallback'> & { allow_fallback?: boolean | undefined };

/** `provider:claude` / `provider:codex` in a run profile's `account`: any account of that provider (VM-1910). */
export const RUN_PROFILE_PROVIDER_PREFIX = 'provider:';

/**
 * The provider a run profile's `account` names directly (`provider:<p>`, VM-1910); null for an account name. An
 * unknown provider after the prefix also returns null (the schema refuses it).
 */
export function runProfileProvider(account: string): Provider | null {
  if (!account.startsWith(RUN_PROFILE_PROVIDER_PREFIX)) return null;
  const p = account.slice(RUN_PROFILE_PROVIDER_PREFIX.length);
  return (PROVIDER_NAMES as readonly string[]).includes(p) ? (p as Provider) : null;
}

/** Whether a profile sets anything: an account, a model, an effort or `allow_fallback: true`. */
export function runProfileSet(p: RunProfileShapeInput | null | undefined): p is RunProfileShapeInput {
  return (
    !!p && (p.account !== undefined || p.model !== undefined || p.effort !== undefined || p.allow_fallback === true)
  );
}

/**
 * A profile as stored (VM-1910): unset fields dropped, `allow_fallback` explicit; null when it sets nothing (an empty
 * profile clears it).
 */
export function normalizeRunProfile(p: RunProfileShapeInput | null | undefined): RunProfileShape | null {
  if (!runProfileSet(p)) return null;
  return {
    ...(p.account !== undefined ? { account: p.account.trim() } : {}),
    ...(p.model !== undefined ? { model: p.model.trim() } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    allow_fallback: p.allow_fallback ?? false,
  };
}

/**
 * The run profile that applies to a task's dev run (VM-1910): the task's own when it sets any field, else its lane's,
 * else null. Whole-profile inheritance: a task profile replaces the lane's entirely, fields are never mixed (a task
 * naming only an effort runs on whatever account the rest of the choice picks, not on the lane's account).
 */
export function effectiveRunProfile(
  task: { run_profile?: RunProfileShape | null } | null | undefined,
  lane: { run_profile?: RunProfileShape | null } | null | undefined,
): RunProfileShape | null {
  const own = task?.run_profile ?? null;
  if (runProfileSet(own)) return own;
  const inherited = lane?.run_profile ?? null;
  return runProfileSet(inherited) ? inherited : null;
}

/**
 * What a run is for (VM-1912): the account, model and effort of the profile as one comparable string
 * (`account=claude-b model= effort=max`), or null when it names none of them (a plain run; `allow_fallback` alone
 * changes no run). A run takes only tasks whose effective profile has its key (`Run.stamps.run_profile`), so one run
 * never mixes tasks of different profiles.
 */
export function runProfileKey(
  p: Pick<RunProfileShape, 'account' | 'model' | 'effort'> | null | undefined,
): string | null {
  if (!p || (p.account === undefined && p.model === undefined && p.effort === undefined)) return null;
  return `account=${p.account ?? ''} model=${p.model ?? ''} effort=${p.effort ?? ''}`;
}
