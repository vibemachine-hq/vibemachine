import { z } from 'zod';
import { EFFORTS } from '../config/enums.js';
import { PROVIDERS, TEXT_LIMITS, lineText, type Provider } from './common.js';
import { named } from './registry.js';

/** `provider:claude` / `provider:codex` in a run profile's `account`: any account of that provider (VM-1910). */
export const RUN_PROFILE_PROVIDER_PREFIX = 'provider:';

/**
 * The provider a run profile's `account` names directly (`provider:<p>`, VM-1910); null for an account name. An
 * unknown provider after the prefix also returns null (the schema refuses it).
 */
export function runProfileProvider(account: string): Provider | null {
  if (!account.startsWith(RUN_PROFILE_PROVIDER_PREFIX)) return null;
  const p = account.slice(RUN_PROFILE_PROVIDER_PREFIX.length);
  return (PROVIDERS as readonly string[]).includes(p) ? (p as Provider) : null;
}

/**
 * Who runs a task or a lane's tasks (VM-1910, part of VM-1782): an account (its name, or `provider:<p>` for any account
 * of that provider), a model id and an effort, each optional; `allow_fallback` lets a limited or unusable chosen account
 * fall back to another (default false). Dev runs honour it from VM-1911; a task's per-mode `model_override` stays.
 */
export const RunProfile = named(
  'RunProfile',
  z.object({
    account: lineText(TEXT_LIMITS.name)
      .refine((a) => !a.startsWith(RUN_PROFILE_PROVIDER_PREFIX) || runProfileProvider(a) !== null, {
        message: `an account name or ${PROVIDERS.map((p) => `${RUN_PROFILE_PROVIDER_PREFIX}${p}`).join(' / ')}`,
      })
      .optional(),
    model: lineText(TEXT_LIMITS.name).optional(),
    effort: z.enum(EFFORTS).optional(),
    allow_fallback: z.boolean().default(false),
  }),
  'Which account, model and effort run a task or a lane (VM-1910)',
);
export type RunProfile = z.infer<typeof RunProfile>;
export type RunProfileInput = z.input<typeof RunProfile>;

/** Whether a profile sets anything: an account, a model, an effort or `allow_fallback: true`. */
export function runProfileSet(p: RunProfileInput | null | undefined): p is RunProfileInput {
  return (
    !!p && (p.account !== undefined || p.model !== undefined || p.effort !== undefined || p.allow_fallback === true)
  );
}

/**
 * A profile as stored (VM-1910): unset fields dropped, `allow_fallback` explicit; null when it sets nothing (an empty
 * profile clears it).
 */
export function normalizeRunProfile(p: RunProfileInput | null | undefined): RunProfile | null {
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
  task: { run_profile?: RunProfile | null } | null | undefined,
  lane: { run_profile?: RunProfile | null } | null | undefined,
): RunProfile | null {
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
export function runProfileKey(p: Pick<RunProfile, 'account' | 'model' | 'effort'> | null | undefined): string | null {
  if (!p || (p.account === undefined && p.model === undefined && p.effort === undefined)) return null;
  return `account=${p.account ?? ''} model=${p.model ?? ''} effort=${p.effort ?? ''}`;
}
