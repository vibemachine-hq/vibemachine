/**
 * Model policy (SPEC §17.23, task 175): provider, model and effort of one run. The provider is the provider of the
 * account the run would get, by account priority (VM-1906, VM-1728: {@link ModelPolicyInput.provider}, from
 * `AccountService.providerFor`), its model and effort the model table's cell
 * (`models.<row>.<provider>`, VM-1675; row = the session mode: dev/test/merge, controller or chat; a dev run of a
 * research or design task takes that type's row, VM-1957, where a rule that does not name the type changes only the
 * effort), adjusted by the
 * first matching `model_policy.rules` entry (task type, labels, attempts, budget, provider; a rule's `provider` without
 * `model` takes that provider's cell), then the lane's model, the lane's run profile, the task's `model_override` for
 * the mode and the task's run profile (VM-1911: precedence task > lane > rules > cell; each sets only the fields it
 * names), then the limit fallback: when the chosen provider has no usable account and `limits.on_limit` is
 * `fallback`, the run uses the other provider's cell. A run profile that pins an account or a provider replaces the
 * limit fallback: the run waits for it ({@link ModelChoice.waiting}) unless the profile's `allow_fallback` is set. The
 * reason is stamped on the run (`stamps.model_reason`, the profile in `stamps.model_profile`).
 *
 * A model that evidently belongs to another provider (a rule's or override's model for the wrong CLI) is replaced by
 * the provider's own cell (task 317), so the CLI never gets a model it rejects.
 */
import { priceOf } from '@vibem/agent-adapters';
import {
  DEFAULT_CONFIG,
  configModeOf,
  modelProvider,
  otherProvider,
  PROVIDER_EFFORTS,
  providerName,
  type Config,
  type Effort,
  type Provider,
  type RunProfile,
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
  /**
   * The run profile that decided fields of the choice (VM-1911), one line for the run page:
   * `task VM-12 run profile: account claude-b, effort max`. Absent without a profile.
   */
  profile?: string;
  /** The account the run must be placed on (VM-1911: a run profile's pinned account, while it is usable). */
  account?: string;
  /**
   * Why the run must not start (VM-1911): the run profile pins an account or provider that cannot take the run and
   * does not allow a fallback. The task waits; the caller refuses the start with this reason.
   */
  waiting?: string;
}

/**
 * A task's or lane's run profile as the model policy sees it (VM-1911): where it comes from, what it sets, and the
 * provider it pins — the pinned account's provider, `provider:<p>`, or its model's provider; null when it pins none.
 */
export interface ProfileInput {
  source: 'task' | 'lane';
  /** The task key or lane key. */
  key: string;
  profile: RunProfile;
  provider: Provider | null;
  /** The pinned account's name (not `provider:<p>`); null when it pins no single account. */
  account: string | null;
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
   * The run's provider before rules and the limit fallback (VM-1906): the provider of the first serviceable account by
   * priority (`AccountService.providerFor`, VM-1728; `claude` without accounts).
   */
  provider: Provider;
  config: Pick<Config, 'models' | 'model_policy' | 'limits'>;
  /** The run's task (none for runs that pick their task themselves). */
  task?: (Pick<Task, 'type' | 'labels' | 'attempts' | 'model_override'> & Partial<Pick<Task, 'size'>>) | null;
  /** The lane's preferred model (SPEC §17.35, task 475): over the rules, under a task's `model_override`. */
  laneModel?: { model: string; lane: string };
  /** The task's or its lane's run profile for a dev run (VM-1911, from `effectiveRunProfile`). */
  profile?: ProfileInput | null;
  /** Share of the daily budget spent (0–100); null without a budget. */
  budgetPct?: number | null;
  /**
   * Whether a provider can take the run now (a usable account where the run can be placed); with `account`, only on
   * that account (a run profile's pin, VM-1911).
   */
  usable?: (provider: Provider, account?: string) => boolean;
  /**
   * Fallback allowed although `limits.on_limit` is not `fallback` (task 50): `wait` past `wait.max_hours` with
   * `then: fallback`, or the owner chose the fallback on a limit inbox item.
   */
  fallbackAllowed?: (provider: Provider) => boolean;
  /**
   * Limit pacing (VM-1809): why the project's runs are paced near an account window's limit (`AccountService.pacing`,
   * `limits.pacing` on), else null. Merge and test runs and dev runs of an S task then take the cheapest cell of the
   * provider among the dev, test and merge rows; a lane model, run profile or task override still wins.
   */
  pacing?: string | null;
}

type Rule = Config['model_policy']['rules'][number];

/** The task types with a row of their own in the model table (VM-1957). */
export const TYPE_ROWS = ['research', 'design'] as const satisfies readonly ModelRow[];

/** The model table row of a dev task's type (VM-1957): `research` or `design`, else null (the `dev` row). */
export function typeRow(type: string | null | undefined): (typeof TYPE_ROWS)[number] | null {
  return (TYPE_ROWS as readonly string[]).includes(type ?? '') ? (type as (typeof TYPE_ROWS)[number]) : null;
}

/** A rule with only its effort change (VM-1957: a rule that does not name a task type keeps the type row's model). */
const effortOnly = (rule: Rule): Rule => ({ ...rule, set: rule.set.effort ? { effort: rule.set.effort } : {} });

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
  const type = mode === 'dev' && !i.session ? typeRow(i.task?.type) : null;
  const row: ModelRow = i.session ?? type ?? mode;
  const prof = i.profile ?? null;
  // A run profile's pinned provider (VM-1911) wins over the account order's.
  const provider = prof?.provider ?? i.provider;
  const cell = modelCell(i.config, row, provider);
  let c: ModelChoice = {
    provider,
    model: cell.model,
    effort: cell.effort,
    reason: `model table (${row}, ${provider})`,
  };
  const index = policy.rules.findIndex((r) => matches(r, { ...i, mode }, c.provider));
  const found = index >= 0 ? policy.rules[index] : undefined;
  // On a task type's row (VM-1957) only a rule that names the type changes the provider or model; others its effort.
  const rule = found && type && !found.when.types?.includes(type) ? effortOnly(found) : found;
  if (rule && !rule.set.provider && !rule.set.model && !rule.set.effort) {
    c = { ...c, reason: `${c.reason}; the model rule "${rule.reason}" does not name ${type} tasks: their row stays` };
  } else if (rule) {
    // A pinned provider is not switched by a rule (task > lane > rules); the rule's model then goes through fitModel.
    if (rule.set.provider && rule.set.provider !== c.provider && !prof?.provider) {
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
  if (i.pacing && !i.session && (mode !== 'dev' || i.task?.size === 'S')) c = paced(c, i.config, i.pacing);
  const { rule: _rule, ...unruled } = c;
  if (i.laneModel) c = { ...unruled, model: i.laneModel.model, reason: `lane ${i.laneModel.lane} model` };
  if (prof?.source === 'lane') c = withProfile(c, prof);
  const override = i.task?.model_override?.[i.mode];
  if (override) {
    const { rule: _r, ...plain } = c;
    c = { ...plain, model: override, reason: `task model_override (${override})` };
  }
  if (prof?.source === 'task') c = withProfile(c, prof);
  c = fitModel(c, i.config, row);
  // The profile's effort must be one the provider's CLI accepts (VM-1965): else the other provider, or the run waits.
  if (prof) {
    c = fitEffort(c, prof, i, row);
    if (c.waiting) return c;
  }
  // A pinned account or provider (VM-1911): it runs there, or waits, or falls back only when the profile allows it.
  if (prof && (prof.account !== null || prof.provider !== null)) return pinned(c, prof, i, row);
  const byPolicy = i.config.limits.on_limit === 'fallback';
  if (i.usable && !i.usable(c.provider) && (byPolicy || i.fallbackAllowed?.(c.provider))) {
    const fallback = otherProvider(c.provider);
    if (fallback && i.usable(fallback)) {
      const p = modelCell(i.config, row, fallback);
      // The destination cell gets the same provider check as a direct choice (VM-1966).
      c = fitModel(
        {
          provider: fallback,
          model: p.model,
          effort: p.effort,
          reason: `no usable ${c.provider} account: fallback to ${fallback}, models.${row}.${fallback} (${byPolicy ? 'limits.on_limit fallback' : 'limit policy: wait exceeded or owner answer'})`,
        },
        i.config,
        row,
      );
    }
  }
  return c;
}

const PACING_ROWS = ['dev', 'test', 'merge'] as const;
/** A model's price for comparing (output per million tokens); unknown models are never picked as cheaper. */
const priceRank = (model: string) => priceOf(model)?.output ?? Infinity;

/**
 * The cheapest of the provider's dev, test and merge cells (VM-1809), when it is cheaper than the choice so far; the
 * provider stays (switching providers is the limit fallback's job).
 */
function paced(c: ModelChoice, config: Pick<Config, 'models'>, why: string): ModelChoice {
  let best: { row: ModelRow; model: string; effort: Effort } | null = null;
  for (const row of PACING_ROWS) {
    const cell = modelCell(config, row, c.provider);
    if (!best || priceRank(cell.model) < priceRank(best.model)) best = { row, ...cell };
  }
  if (!best || !(priceRank(best.model) < priceRank(c.model))) return c;
  const { rule: _rule, ...rest } = c;
  return {
    ...rest,
    model: best.model,
    effort: best.effort,
    reason: `${why}: the cheapest cell models.${best.row}.${c.provider} (instead of ${c.reason})`,
  };
}

/** `task VM-12 run profile` / `lane UI run profile`. */
const profileName = (p: ProfileInput) => `${p.source} ${p.key} run profile`;

/** The pinned account or provider of a profile as words: `account claude-b` / `any codex account`. */
const pinText = (p: ProfileInput) => (p.account !== null ? `account ${p.account}` : `any ${p.provider} account`);

/**
 * The fields a run profile sets over the choice so far (VM-1911): its model and effort. The rule line stays when the
 * profile leaves one of the rule's changes in effect.
 */
function withProfile(c: ModelChoice, p: ProfileInput): ModelChoice {
  const set = [
    ...(p.account !== null || p.provider !== null ? [pinText(p)] : []),
    ...(p.profile.model ? [`model ${p.profile.model}`] : []),
    ...(p.profile.effort ? [`effort ${p.profile.effort}`] : []),
    ...(p.profile.allow_fallback ? ['fallback allowed'] : []),
  ];
  const line = `${profileName(p)}: ${set.join(', ') || 'nothing set'}`;
  const sets = !!p.profile.model || !!p.profile.effort;
  const next: ModelChoice = {
    ...c,
    ...(p.profile.model ? { model: p.profile.model } : {}),
    ...(p.profile.effort ? { effort: p.profile.effort } : {}),
    profile: line,
    reason: sets ? `${line}; under it: ${c.reason}` : `${c.reason}; ${line}`,
  };
  // Model and effort both from the profile: no rule's change is left in effect.
  if (p.profile.model && p.profile.effort) delete next.rule;
  return next;
}

/**
 * The end of a choice whose run profile pins an account or a provider (VM-1911): placed there when it can take the
 * run; else, with `allow_fallback`, another account of the provider, then the other provider's cell; else waiting.
 */
function pinned(c: ModelChoice, p: ProfileInput, i: ModelPolicyInput, row: ModelRow): ModelChoice {
  const account = p.account ?? undefined;
  const at = account !== undefined ? { account } : {};
  if (!i.usable || i.usable(c.provider, account)) return { ...c, ...at };
  if (!p.profile.allow_fallback) {
    return {
      ...c,
      ...at,
      waiting: `${pinText(p)} (${profileName(p)}) cannot take the run and the profile allows no fallback`,
    };
  }
  if (account !== undefined && i.usable(c.provider)) {
    return {
      ...c,
      reason: `${c.reason}; ${pinText(p)} cannot take the run: another ${c.provider} account (allow_fallback)`,
    };
  }
  const fallback = otherProvider(c.provider);
  if (fallback && i.usable(fallback)) {
    const cell = modelCell(i.config, row, fallback);
    const { rule: _rule, ...rest } = c;
    return fitModel(
      {
        ...rest,
        provider: fallback,
        model: cell.model,
        effort: cell.effort,
        reason: `${pinText(p)} cannot take the run: fallback to ${fallback}, models.${row}.${fallback} (${profileName(p)} allows a fallback)`,
      },
      i.config,
      row,
    );
  }
  // Nothing can take it: placement refuses with its own reasons, as without a profile.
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
 * policy picks for the design task in a dev run (VM-1840; VM-1957: the design row) — when the provider is its
 * provider, else from the `models.design.<provider>` cell.
 */
export function variantModel(
  config: Pick<Config, 'models'>,
  own: Pick<ModelChoice, 'provider' | 'model' | 'effort'>,
  want: { name: string; provider: Provider; model?: string | undefined; effort?: Effort | undefined },
): ModelChoice {
  const base = want.provider === own.provider ? own : modelCell(config, 'design', want.provider);
  return fitModel(
    {
      provider: want.provider,
      model: want.model ?? base.model,
      effort: want.effort ?? base.effort,
      reason: `design variant ${want.name}`,
    },
    config,
    'design',
  );
}

/**
 * A run profile's effort on a provider whose CLI does not accept it (VM-1965: `ultra` is Codex only): without a pinned
 * provider the run goes to the other provider (its model table cell, the profile's effort) when that one accepts the
 * effort and can take the run; else it waits with the reason instead of a run the adapter refuses.
 */
function fitEffort(c: ModelChoice, p: ProfileInput, i: ModelPolicyInput, row: ModelRow): ModelChoice {
  const effort = p.profile.effort;
  if (!effort || PROVIDER_EFFORTS[c.provider].includes(effort)) return c;
  const name = providerName(c.provider);
  const refused = `${name} does not accept effort ${effort} (one of ${PROVIDER_EFFORTS[c.provider].join(', ')})`;
  const other = p.provider === null ? otherProvider(c.provider) : null;
  if (other && PROVIDER_EFFORTS[other].includes(effort)) {
    if (!i.usable || i.usable(other)) {
      const { rule: _rule, ...rest } = c;
      return fitModel(
        {
          ...rest,
          provider: other,
          model: modelCell(i.config, row, other).model,
          reason: `${profileName(p)}: effort ${effort}; ${refused}: ${other}, models.${row}.${other}`,
        },
        i.config,
        row,
      );
    }
    return {
      ...c,
      waiting: `${profileName(p)} asks for effort ${effort}: ${refused} and no ${providerName(other)} account can take the run`,
    };
  }
  return { ...c, waiting: `${profileName(p)} asks for effort ${effort}: ${refused}` };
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
