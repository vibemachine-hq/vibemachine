/**
 * Limit pacing, part 2 (task VM-1809, SPEC §17.8): an account window is tight when its forecast at the current pace
 * (VM-1008 `limitForecast`) says it runs out before it resets. While every account a project's dev runs may use is
 * tight, the scheduler starts one dev run at a time, holds L tasks until the reset and S tasks, merge and test runs
 * take the cheapest cell of the provider's model table. `limits.pacing: false` turns it off.
 */
import { limitForecast, providerWindowOf, type Account, type UsageWindowKey } from '@vibem/shared';

/** Why runs are paced: the tight window of an account and when it runs out and resets. */
export interface LimitPacing {
  account: string;
  window: UsageWindowKey;
  exhaust_at: string;
  resets_at: string;
  reason: string;
}

const WINDOW_LABEL: Record<UsageWindowKey, string> = { five_hour: '5h window', weekly: 'weekly window' };
const KEYS: readonly UsageWindowKey[] = ['five_hour', 'weekly'];
const hhmm = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')}Z`;

/**
 * The first window of a subscription account forecast to run out before its reset, null when every window lasts
 * (or reports too little to forecast). API-key accounts have no windows and are never tight.
 */
export function accountPacing(a: Pick<Account, 'name' | 'kind' | 'provider_limits'>, now: number): LimitPacing | null {
  if (a.kind !== 'subscription') return null;
  for (const key of KEYS) {
    const f = limitForecast(a.provider_limits, key, now);
    if (!f || f.resets_first) continue;
    const resets_at = providerWindowOf(a.provider_limits, key)?.resets_at;
    if (!resets_at) continue;
    return {
      account: a.name,
      window: key,
      exhaust_at: f.exhaust_at,
      resets_at,
      reason: `limit pacing: ${a.name} ${WINDOW_LABEL[key]} runs out about ${hhmm(f.exhaust_at)}, before its reset at ${hhmm(resets_at)}`,
    };
  }
  return null;
}
