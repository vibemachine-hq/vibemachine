/**
 * Model policy (SPEC §17.23, task 175): provider, model and effort of one run from the mode profile, adjusted by the
 * first matching `model_policy.rules` entry (task type, labels, attempts, budget, provider), then the task's
 * `model_override` for the mode (wins over rules), then the limit fallback: when the chosen provider has no usable
 * account and `limits.on_limit` is `fallback`, the run uses `limits.fallback.<mode>` with its
 * `model_policy.providers` profile. The reason is stamped on the run (`stamps.model_reason`).
 *
 * A model that evidently belongs to another provider (e.g. only `modes.dev.provider` switched to codex while the
 * model stays the Claude default) is replaced by `model_policy.providers.<provider>` (task 317), so the CLI never
 * gets a model it rejects.
 */
import {
  configModeOf,
  modelProvider,
  type Config,
  type Effort,
  type Provider,
  type Task,
  type ScheduledMode,
} from '@vibem/shared';

export interface ModelChoice {
  provider: Provider;
  model: string;
  effort: Effort;
  reason: string;
  /**
   * The `model_policy.rules` entry that decided the choice (VM-1674), as its position, conditions and change:
   * `rule 4: modes dev · sizes S · providers claude → model claude-sonnet-5-5`. Absent when no rule decided it (the
   * mode profile, or a lane model, task override or limit fallback replaced the rule's choice).
   */
  rule?: string;
}

/** A rule as one line for the run page (VM-1674): `rule <n>: <conditions> → <change>`. */
export function ruleText(rule: Rule, index: number): string {
  const w = rule.when as Record<string, unknown>;
  const when = Object.entries(w)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) =>
      k === 'min_budget_pct'
        ? `≥ ${String(v)} % of the daily budget`
        : k === 'min_attempts'
          ? `attempts ≥ ${String(v)}`
          : `${k} ${Array.isArray(v) ? v.join(', ') : String(v)}`,
    );
  const set = Object.entries(rule.set as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k} ${String(v)}`);
  return `rule ${index + 1}: ${when.join(' · ') || 'always'} → ${set.join(', ') || 'no change'}`;
}

export interface ModelPolicyInput {
  mode: ScheduledMode;
  config: Pick<Config, 'modes' | 'model_policy' | 'limits'>;
  /** The run's task (none for runs that pick their task themselves). */
  task?: (Pick<Task, 'type' | 'labels' | 'attempts' | 'model_override'> & Partial<Pick<Task, 'size'>>) | null;
  /** The lane's preferred model (SPEC §17.35, task 475): over the rules, under a task's `model_override`. */
  laneModel?: { model: string; lane: string };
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
  // Research and design runs recorded before VM-1839 read the dev settings (VM-1840).
  const mode = configModeOf(i.mode);
  const profile = i.config.modes[mode];
  let c: ModelChoice = {
    provider: profile.provider,
    model: profile.model,
    effort: profile.effort,
    reason: 'mode profile',
  };
  const index = policy.rules.findIndex((r) => matches(r, { ...i, mode }, c.provider));
  const rule = index >= 0 ? policy.rules[index] : undefined;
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
      rule: ruleText(rule, index),
    };
  }
  const { rule: _rule, ...unruled } = c;
  if (i.laneModel) c = { ...unruled, model: i.laneModel.model, reason: `lane ${i.laneModel.lane} model` };
  const override = i.task?.model_override?.[i.mode];
  if (override) c = { ...unruled, model: override, reason: `task model_override (${override})` };
  c = fitModel(c, policy);
  const byPolicy = i.config.limits.on_limit === 'fallback';
  if (i.usable && !i.usable(c.provider) && (byPolicy || i.fallbackAllowed?.(c.provider))) {
    const fallback = i.config.limits.fallback[mode];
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

/** Replaces a model of another provider by that provider's `model_policy.providers` profile model (task 317). */
/**
 * Provider, model and effort of a manual chat (task 80) the owner set explicitly; what they left out comes from the
 * dev profile (same provider) or `model_policy.providers.<provider>` (another provider). A model of another provider is
 * replaced as in {@link chooseModel}.
 */
export function chatModel(
  config: Pick<Config, 'modes' | 'model_policy'>,
  want: { provider: Provider; model?: string | undefined; effort?: Effort | undefined },
): ModelChoice {
  const dev = config.modes.dev;
  const base = want.provider === dev.provider ? dev : config.model_policy.providers[want.provider];
  if (!base && !want.model) {
    throw new Error(`no model configured for ${want.provider} (set model_policy.providers.${want.provider})`);
  }
  return fitModel(
    {
      provider: want.provider,
      model: want.model ?? base!.model,
      effort: want.effort ?? base?.effort ?? dev.effort,
      reason: `chat: owner chose ${want.provider}${want.model ? ` ${want.model}` : ''}`,
    },
    config.model_policy,
  );
}

/**
 * A design variant's provider/model/effort (VM-504): what the variant names; the rest from `own` — the model the
 * policy picks for the design task in a dev run (VM-1840: the dev profile with the design task's rule) — when the
 * provider is its provider, else from `model_policy.providers.<provider>`.
 */
export function variantModel(
  config: Pick<Config, 'model_policy'>,
  own: Pick<ModelChoice, 'provider' | 'model' | 'effort'>,
  want: { name: string; provider: Provider; model?: string | undefined; effort?: Effort | undefined },
): ModelChoice {
  const base = want.provider === own.provider ? own : config.model_policy.providers[want.provider];
  if (!base && !want.model) {
    throw new Error(
      `design variant ${want.name}: no model configured for ${want.provider} (set its model or model_policy.providers.${want.provider})`,
    );
  }
  return fitModel(
    {
      provider: want.provider,
      model: want.model ?? base!.model,
      effort: want.effort ?? base?.effort ?? own.effort,
      reason: `design variant ${want.name}`,
    },
    config.model_policy,
  );
}

function fitModel(c: ModelChoice, policy: Config['model_policy']): ModelChoice {
  const owner = modelProvider(c.model);
  if (!owner || owner === c.provider) return c;
  const p = policy.providers[c.provider];
  if (!p) return c;
  return {
    ...c,
    model: p.model,
    reason: `${c.reason}; model ${c.model} is a ${owner} model: ${c.provider} uses model_policy.providers.${c.provider} (${p.model})`,
  };
}

function matches(rule: Rule, i: ModelPolicyInput, provider: Provider): boolean {
  const w = rule.when;
  const t = i.task;
  if (w.modes && !(w.modes as readonly string[]).includes(i.mode)) return false;
  if (w.providers && !w.providers.includes(provider)) return false;
  if (w.types && !(t && w.types.includes(t.type))) return false;
  if (w.labels && !(t && t.labels.some((l) => w.labels!.includes(l)))) return false;
  // Tasks from before sizes (VM-1659) count as M.
  if (w.sizes && !(t && w.sizes.includes(t.size ?? 'M'))) return false;
  if (w.min_attempts !== undefined && !(t && t.attempts >= w.min_attempts)) return false;
  if (w.min_budget_pct !== undefined && !(i.budgetPct != null && i.budgetPct >= w.min_budget_pct)) return false;
  return true;
}
