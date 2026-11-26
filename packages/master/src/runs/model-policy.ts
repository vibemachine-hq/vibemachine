/**
 * Model policy (SPEC §17.23, task 175): provider, model and effort of one run from the mode profile, adjusted by the
 * first matching `model_policy.rules` entry (task type, labels, attempts, budget, provider), then the task's
 * `model_override` for the mode (wins over rules), then the limit fallback: when the chosen provider has no usable
 * account and `limits.on_limit` is `fallback`, the run uses `limits.fallback.<mode>` with its
 * `model_policy.providers` profile. The reason is stamped on the run (`stamps.model_reason`).
 */
import type { Config, Effort, Provider, Task, WorkMode } from '@vibem/shared';

export interface ModelChoice {
  provider: Provider;
  model: string;
  effort: Effort;
  reason: string;
}

export interface ModelPolicyInput {
  mode: WorkMode;
  config: Pick<Config, 'modes' | 'model_policy' | 'limits'>;
  /** The run's task (none for runs that pick their task themselves). */
  task?: Pick<Task, 'type' | 'labels' | 'attempts' | 'model_override'> | null;
  /** Share of the daily budget spent (0–100); null without a budget. */
  budgetPct?: number | null;
  /** Whether a provider can take the run now (a usable account where the run can be placed). */
  usable?: (provider: Provider) => boolean;
  /**
   * Fallback allowed although `limits.on_limit` is not `fallback` (task 50): `wait` past `wait.max_hours` with
   * `then: fallback`, or the owner chose the fallback on a limit inbox item.
   */
  fallbackAllowed?: (provider: Provider) => boolean;
}

type Rule = Config['model_policy']['rules'][number];

export function chooseModel(i: ModelPolicyInput): ModelChoice {
  const policy = i.config.model_policy;
  const profile = i.config.modes[i.mode];
  let c: ModelChoice = {
    provider: profile.provider,
    model: profile.model,
    effort: profile.effort,
    reason: 'mode profile',
  };
  const rule = policy.rules.find((r) => matches(r, i, c.provider));
  if (rule) {
    if (rule.set.provider && rule.set.provider !== c.provider) {
      const p = policy.providers[rule.set.provider];
      c = { ...c, provider: rule.set.provider, ...(p ? { model: p.model, effort: p.effort } : {}) };
    }
    c = {
      ...c,
      ...(rule.set.model ? { model: rule.set.model } : {}),
      ...(rule.set.effort ? { effort: rule.set.effort } : {}),
      reason: rule.reason,
    };
  }
  const override = i.task?.model_override?.[i.mode];
  if (override) c = { ...c, model: override, reason: `task model_override (${override})` };
  const byPolicy = i.config.limits.on_limit === 'fallback';
  if (i.usable && !i.usable(c.provider) && (byPolicy || i.fallbackAllowed?.(c.provider))) {
    const fallback = i.config.limits.fallback[i.mode];
    const p = fallback !== 'none' ? policy.providers[fallback] : undefined;
    if (fallback !== 'none' && fallback !== c.provider && p && i.usable(fallback)) {
      c = {
        provider: fallback,
        model: p.model,
        effort: p.effort,
        reason: `no usable ${c.provider} account: fallback to ${fallback} (${byPolicy ? 'limits.on_limit fallback' : 'limit policy: wait exceeded or owner answer'})`,
      };
    }
  }
  return c;
}

function matches(rule: Rule, i: ModelPolicyInput, provider: Provider): boolean {
  const w = rule.when;
  const t = i.task;
  if (w.modes && !w.modes.includes(i.mode)) return false;
  if (w.providers && !w.providers.includes(provider)) return false;
  if (w.types && !(t && w.types.includes(t.type))) return false;
  if (w.labels && !(t && t.labels.some((l) => w.labels!.includes(l)))) return false;
  if (w.min_attempts !== undefined && !(t && t.attempts >= w.min_attempts)) return false;
  if (w.min_budget_pct !== undefined && !(i.budgetPct != null && i.budgetPct >= w.min_budget_pct)) return false;
  return true;
}
