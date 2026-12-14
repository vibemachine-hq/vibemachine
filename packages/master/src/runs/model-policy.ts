/**
 * Model policy (SPEC §17.23, task 175): provider, model and effort of one run. The provider is the provider of the
 * account the run would get, in the mode's account order (VM-1906: {@link ModelPolicyInput.provider}, from
 * `AccountService.providerFor`), its model and effort the model table's cell
 * (`models.<row>.<provider>`, VM-1675; row = the session mode: dev/test/merge, controller or chat), adjusted by the
 * first matching `model_policy.rules` entry (task type, labels, attempts, budget, provider; a rule's `provider` without
 * `model` takes that provider's cell), then the task's `model_override` for the mode (wins over rules), then the limit
 * fallback: when the chosen provider has no usable account and `limits.on_limit` is `fallback`, the run uses the other
 * provider's cell. The reason is stamped on the run (`stamps.model_reason`).
 *
 * A model that evidently belongs to another provider (a rule's or override's model for the wrong CLI) is replaced by
 * the provider's own cell (task 317), so the CLI never gets a model it rejects.
 */
import {
  DEFAULT_CONFIG,
  configModeOf,
  modelProvider,
  otherProvider,
  type Config,
  type Effort,
  type Provider,
  type Task,
  type ScheduledMode,
} from '@vibem/shared';

/** A row of the model table (VM-1675). */
export type ModelRow = keyof Config['models'];

export interface ModelChoice {
  provider: Provider;
  model: string;
  effort: Effort;
  reason: string;
  /**
   * The `model_policy.rules` entry that decided the choice (VM-1674), as its position, conditions and change:
   * `rule 4: modes dev · sizes S · providers claude → model claude-sonnet-5-5`. Absent when no rule decided it (the
   * model table's cell, or a lane model, task override or limit fallback replaced the rule's choice).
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
  /** An interactive session's mode (controller, chat): its row of the model table. */
  session?: 'controller' | 'chat' | undefined;
  /**
   * The run's provider before rules and the limit fallback (VM-1906): the provider of the first serviceable account in
   * the mode's account order (`AccountService.providerFor`; `claude` without accounts).
   */
  provider: Provider;
  config: Pick<Config, 'models' | 'model_policy' | 'limits'>;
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

/** The model table's cell of a row and provider (VM-1675). */
export function modelCell(
  config: Pick<Config, 'models'>,
  row: ModelRow,
  provider: Provider,
): { model: string; effort: Effort } {
  return config.models[row][provider];
}

export function chooseModel(i: ModelPolicyInput): ModelChoice {
  const policy = i.config.model_policy;
  // Research and design runs recorded before VM-1839 read the dev settings (VM-1840).
  const mode = configModeOf(i.mode);
  const row: ModelRow = i.session ?? mode;
  const provider = i.provider;
  const cell = modelCell(i.config, row, provider);
  let c: ModelChoice = {
    provider,
    model: cell.model,
    effort: cell.effort,
    reason: `model table (${row}, ${provider})`,
  };
  const index = policy.rules.findIndex((r) => matches(r, { ...i, mode }, c.provider));
  const rule = index >= 0 ? policy.rules[index] : undefined;
  if (rule) {
    if (rule.set.provider && rule.set.provider !== c.provider) {
      const p = modelCell(i.config, row, rule.set.provider);
      c = { ...c, provider: rule.set.provider, model: p.model, effort: p.effort };
    }
    c = {
      ...c,
      ...(rule.set.model ? { model: rule.set.model } : {}),
      ...(rule.set.effort ? { effort: rule.set.effort } : {}),
      reason: `${rule.reason} (models.${row}.${c.provider}, ${ruleText(rule, index)})`,
      rule: ruleText(rule, index),
    };
  }
  const { rule: _rule, ...unruled } = c;
  if (i.laneModel) c = { ...unruled, model: i.laneModel.model, reason: `lane ${i.laneModel.lane} model` };
  const override = i.task?.model_override?.[i.mode];
  if (override) c = { ...unruled, model: override, reason: `task model_override (${override})` };
  c = fitModel(c, i.config, row);
  const byPolicy = i.config.limits.on_limit === 'fallback';
  if (i.usable && !i.usable(c.provider) && (byPolicy || i.fallbackAllowed?.(c.provider))) {
    const fallback = otherProvider(c.provider);
    if (fallback && i.usable(fallback)) {
      const p = modelCell(i.config, row, fallback);
      c = {
        provider: fallback,
        model: p.model,
        effort: p.effort,
        reason: `no usable ${c.provider} account: fallback to ${fallback}, models.${row}.${fallback} (${byPolicy ? 'limits.on_limit fallback' : 'limit policy: wait exceeded or owner answer'})`,
      };
    }
  }
  return c;
}

/**
 * Provider, model and effort of a manual chat (task 80) the owner set explicitly; what they left out comes from the
 * model table's chat row for that provider (VM-1675). A model of another provider is replaced as in
 * {@link chooseModel}.
 */
export function chatModel(
  config: Pick<Config, 'models'>,
  want: { provider: Provider; model?: string | undefined; effort?: Effort | undefined },
): ModelChoice {
  const base = modelCell(config, 'chat', want.provider);
  return fitModel(
    {
      provider: want.provider,
      model: want.model ?? base.model,
      effort: want.effort ?? base.effort,
      reason: `chat: owner chose ${want.provider}${want.model ? ` ${want.model}` : ''}`,
    },
    config,
    'chat',
  );
}

/**
 * A design variant's provider/model/effort (VM-504): what the variant names; the rest from `own` — the model the
 * policy picks for the design task in a dev run (VM-1840: the dev cell with the design task's rule) — when the
 * provider is its provider, else from the `models.dev.<provider>` cell.
 */
export function variantModel(
  config: Pick<Config, 'models'>,
  own: Pick<ModelChoice, 'provider' | 'model' | 'effort'>,
  want: { name: string; provider: Provider; model?: string | undefined; effort?: Effort | undefined },
): ModelChoice {
  const base = want.provider === own.provider ? own : modelCell(config, 'dev', want.provider);
  return fitModel(
    {
      provider: want.provider,
      model: want.model ?? base.model,
      effort: want.effort ?? base.effort,
      reason: `design variant ${want.name}`,
    },
    config,
    'dev',
  );
}

/**
 * Replaces a model of another provider by the provider's own cell of the row (task 317, VM-1675); when the cell itself
 * holds another provider's model, by the cell's shipped default.
 */
function fitModel(c: ModelChoice, config: Pick<Config, 'models'>, row: ModelRow): ModelChoice {
  const owner = modelProvider(c.model);
  if (!owner || owner === c.provider) return c;
  const cell = modelCell(config, row, c.provider).model;
  const fits = (m: string) => [null, c.provider].includes(modelProvider(m));
  const model = fits(cell) ? cell : DEFAULT_CONFIG.models[row][c.provider].model;
  const source = fits(cell) ? `models.${row}.${c.provider}` : `the default of models.${row}.${c.provider}`;
  return {
    ...c,
    model,
    reason: `${c.reason}; model ${c.model} is a ${owner} model: ${c.provider} uses ${source} (${model})`,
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
