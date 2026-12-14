// Model policy (SPEC §17.23, task 175): table-driven rules, override, limit fallback, and the stamped reason.
import { DEFAULT_CONFIG, type Config, type Provider, type Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { chatModel, chooseModel, variantModel, type ModelPolicyInput } from './model-policy.js';

type T = Pick<Task, 'type' | 'labels' | 'attempts' | 'model_override'> & Partial<Pick<Task, 'size'>>;
const task = (t: Partial<T> = {}): T => ({ type: 'feature', labels: [], attempts: 0, model_override: {}, ...t });
const withConfig = (patch: Partial<Config>): Config => ({ ...DEFAULT_CONFIG, ...patch });
/** `model` in the dev cell of `provider` of the model table (VM-1675); the other cells are the defaults. */
const withCell = (provider: Provider, model: string): Config =>
  withConfig({
    models: {
      ...DEFAULT_CONFIG.models,
      dev: { ...DEFAULT_CONFIG.models.dev, [provider]: { ...DEFAULT_CONFIG.models.dev[provider], model } },
    },
  });

/** {@link chooseModel} with the account order's provider (VM-1906) claude unless the input names one. */
const choose = (i: Omit<ModelPolicyInput, 'provider'> & { provider?: Provider }) =>
  chooseModel({ provider: 'claude', ...i });

describe('chooseModel (task 175)', () => {
  const cases: [
    string,
    Partial<ModelPolicyInput>,
    Partial<Omit<ReturnType<typeof chooseModel>, 'reason'>> & { reason?: string | RegExp },
  ][] = [
    [
      'feature: the model table cell',
      { task: task() },
      { provider: 'claude', model: 'claude-opus-5-5', effort: 'medium', reason: 'model table (dev, claude)' },
    ],
    ['no task: the mode profile', { task: null }, { model: 'claude-opus-5-5', reason: 'model table (dev, claude)' }],
    // VM-1674: the chore rule is gone (it also caught large chores); size S picks the cheaper model.
    [
      'chore → the mode profile',
      { task: task({ type: 'chore' }) },
      { model: 'claude-opus-5-5', reason: 'model table (dev, claude)' },
    ],
    [
      'size S → cheaper model (VM-1659)',
      { task: task({ size: 'S' }) },
      { model: 'claude-sonnet-5-5', reason: /size S/ },
    ],
    ['size L → more effort (VM-1659)', { task: task({ size: 'L' }) }, { effort: 'high', reason: /size L/ }],
    // The label alone no longer matches: the migration made its tasks size S.
    ['small label alone → the profile', { task: task({ labels: ['small'] }) }, { model: 'claude-opus-5-5' }],
    [
      'attempts ≥ 2 → more effort (before the size rules)',
      { task: task({ size: 'S', attempts: 2 }) },
      {
        model: 'claude-opus-5-5',
        effort: 'high',
        reason: /^attempt 3 or later: more effort \(models\.dev\.claude, rule \d+: /i,
      },
    ],
    ['research → stronger model', { task: task({ type: 'research' }) }, { model: 'claude-opus-5-5', effort: 'high' }],
    ['architecture label → more effort', { task: task({ labels: ['architecture'] }) }, { effort: 'high' }],
    // VM-1674: no built-in budget rule (it was inert without budget.daily_usd); projects add their own.
    ['budget 85 % spent → unchanged', { task: task(), budgetPct: 85 }, { model: 'claude-opus-5-5' }],
    ['budget 50 % → unchanged', { task: task(), budgetPct: 50 }, { model: 'claude-opus-5-5' }],
    [
      'test mode: dev rules do not apply',
      { mode: 'test', task: task({ type: 'chore' }) },
      { model: 'claude-sonnet-5-5', effort: 'low', reason: 'model table (test, claude)' },
    ],
    [
      'task model_override wins over rules',
      { task: task({ size: 'S', model_override: { dev: 'claude-haiku-5-5' } }) },
      { model: 'claude-haiku-5-5', effort: 'medium', reason: 'task model_override (claude-haiku-5-5)' },
    ],
    [
      'override of another mode is ignored',
      { task: task({ model_override: { test: 'x' } }) },
      { model: 'claude-opus-5-5' },
    ],
  ];
  it.each(cases)('%s', (_name, input, expected) => {
    const c = choose({ mode: 'dev', config: DEFAULT_CONFIG, ...input });
    const { reason, ...rest } = expected;
    expect(c).toMatchObject(rest);
    if (reason instanceof RegExp) expect(c.reason).toMatch(reason);
    else if (reason) expect(c.reason).toBe(reason);
  });

  it('names the deciding rule with its conditions and change; an override or the profile names none (VM-1674)', () => {
    const small = choose({ mode: 'dev', config: DEFAULT_CONFIG, task: task({ size: 'S' }) });
    const at = DEFAULT_CONFIG.model_policy.rules.findIndex((r) => r.reason === 'size S: cheaper model') + 1;
    expect(small.rule).toBe(`rule ${at}: modes dev · sizes S · providers claude → model claude-sonnet-5-5`);
    const budget = withConfig({
      model_policy: {
        ...DEFAULT_CONFIG.model_policy,
        rules: [{ when: { min_budget_pct: 80, min_attempts: 1 }, set: { effort: 'low' }, reason: 'budget' }],
      },
    });
    expect(choose({ mode: 'dev', config: budget, task: task({ attempts: 1 }), budgetPct: 90 }).rule).toBe(
      'rule 1: ≥ 80 % of the daily budget · attempts ≥ 1 → effort low',
    );
    expect(choose({ mode: 'dev', config: DEFAULT_CONFIG, task: task() }).rule).toBeUndefined();
    const override = { size: 'S' as const, model_override: { dev: 'claude-haiku-5-5' } };
    expect(choose({ mode: 'dev', config: DEFAULT_CONFIG, task: task(override) }).rule).toBeUndefined();
  });

  it("near the limit: falls back to the other provider's cell per limits.on_limit, only when it is usable", () => {
    const usable = (ok: Provider[]) => (p: Provider) => ok.includes(p);
    const fallback = withConfig({ limits: { ...DEFAULT_CONFIG.limits, on_limit: 'fallback' } });
    expect(choose({ mode: 'dev', config: fallback, task: task(), usable: usable(['codex']) })).toEqual({
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'medium',
      reason: 'no usable claude account: fallback to codex, models.dev.codex (limits.on_limit fallback)',
    });
    // Every mode falls back now (VM-1675: no per-mode fallback provider), to its own row's cell.
    const test = withConfig({
      limits: { ...DEFAULT_CONFIG.limits, on_limit: 'fallback' },
      models: {
        ...DEFAULT_CONFIG.models,
        test: { ...DEFAULT_CONFIG.models.test, codex: { model: 'gpt-6', effort: 'low' } },
      },
    });
    expect(choose({ mode: 'test', config: test, usable: usable(['codex']) })).toMatchObject({
      provider: 'codex',
      model: 'gpt-6',
      effort: 'low',
    });
    // Fallback unusable too, or the policy waits/asks: unchanged.
    expect(choose({ mode: 'dev', config: fallback, usable: usable([]) }).provider).toBe('claude');
    expect(choose({ mode: 'dev', config: DEFAULT_CONFIG, usable: usable(['codex']) }).provider).toBe('claude');
    expect(choose({ mode: 'dev', config: fallback, usable: usable(['claude', 'codex']) }).provider).toBe('claude');
    // The owner allowed the fallback (wait exceeded): the same cell.
    expect(
      choose({ mode: 'dev', config: DEFAULT_CONFIG, usable: usable(['codex']), fallbackAllowed: () => true }),
    ).toMatchObject({ provider: 'codex', model: 'gpt-6-luna' });
  });

  it('controller sessions and chats use their own rows and the provider of their account (VM-1675, VM-1906)', () => {
    const config = withConfig({
      models: {
        ...DEFAULT_CONFIG.models,
        controller: {
          claude: { model: 'claude-sonnet-5-5', effort: 'low' },
          codex: { model: 'gpt-6', effort: 'high' },
        },
        chat: { claude: { model: 'claude-haiku-5-5', effort: 'low' }, codex: { model: 'gpt-6', effort: 'low' } },
      },
    });
    expect(choose({ mode: 'dev', session: 'controller', provider: 'codex', config })).toEqual({
      provider: 'codex',
      model: 'gpt-6',
      effort: 'high',
      reason: 'model table (controller, codex)',
    });
    expect(choose({ mode: 'dev', session: 'chat', config })).toMatchObject({
      provider: 'claude',
      model: 'claude-haiku-5-5',
      reason: 'model table (chat, claude)',
    });
    expect(chatModel(config, { provider: 'codex' })).toMatchObject({ model: 'gpt-6', effort: 'low' });
    expect(chatModel(config, { provider: 'codex', model: 'gpt-5.5', effort: 'max' })).toMatchObject({
      model: 'gpt-5.5',
      effort: 'max',
    });
    // A design variant on another provider takes the dev row's cell of that provider.
    const own = { provider: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const };
    expect(variantModel(config, own, { name: 'b', provider: 'codex' })).toMatchObject({ model: 'gpt-6-luna' });
    expect(variantModel(config, own, { name: 'a', provider: 'claude' })).toMatchObject({ effort: 'high' });
  });

  it('rules may switch the provider (its cell of the row) and are layered config', () => {
    const config = withConfig({
      model_policy: {
        ...DEFAULT_CONFIG.model_policy,
        rules: [{ when: { labels: ['codex'] }, set: { provider: 'codex' }, reason: 'labelled for codex' }],
      },
    });
    expect(choose({ mode: 'dev', config, task: task({ labels: ['codex'] }) })).toEqual({
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'medium',
      reason: 'labelled for codex (models.dev.codex, rule 1: labels codex → provider codex)',
      rule: 'rule 1: labels codex → provider codex',
    });
    // A codex project: claude-only default rules do not touch it.
    const codex = withCell('codex', 'gpt-6');
    expect(choose({ mode: 'dev', provider: 'codex', config: codex, task: task({ type: 'chore' }) })).toMatchObject({
      provider: 'codex',
      model: 'gpt-6',
      reason: 'model table (dev, codex)',
    });
  });

  it("a model of another provider is replaced by the provider's own cell (task 317)", () => {
    const only = withCell;
    const c = choose({ mode: 'dev', provider: 'codex', config: only('codex', 'claude-opus-5-5'), task: task() });
    expect(c).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'medium' });
    expect(c.reason).toMatch(/claude-opus-5-5 is a claude model: codex uses the default of models\.dev\.codex/);
    // An explicit codex model or an unknown custom model is kept.
    expect(choose({ mode: 'dev', provider: 'codex', config: only('codex', 'gpt-6'), task: task() }).model).toBe(
      'gpt-6',
    );
    expect(
      choose({ mode: 'dev', provider: 'codex', config: only('codex', 'my-local-model'), task: task() }).model,
    ).toBe('my-local-model');
    // The other way round, and for a task override of the wrong provider.
    expect(choose({ mode: 'test', config: withConfig({}), task: task() }).model).toBe('claude-sonnet-5-5');
    expect(choose({ mode: 'dev', config: only('claude', 'gpt-6'), task: task() }).model).toBe('claude-opus-5-5');
    expect(
      choose({
        mode: 'dev',
        provider: 'codex',
        config: only('codex', 'gpt-6'),
        task: task({ model_override: { dev: 'opus' } }),
      }).model,
    ).toBe('gpt-6');
  });
});
