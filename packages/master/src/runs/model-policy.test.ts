// Model policy (SPEC §17.23, task 175): table-driven rules, override, limit fallback, and the stamped reason.
import { DEFAULT_CONFIG, type Config, type Provider, type Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { chooseModel, type ModelPolicyInput } from './model-policy.js';

type T = Pick<Task, 'type' | 'labels' | 'attempts' | 'model_override'> & Partial<Pick<Task, 'size'>>;
const task = (t: Partial<T> = {}): T => ({ type: 'feature', labels: [], attempts: 0, model_override: {}, ...t });
const withConfig = (patch: Partial<Config>): Config => ({ ...DEFAULT_CONFIG, ...patch });

describe('chooseModel (task 175)', () => {
  const cases: [
    string,
    Partial<ModelPolicyInput>,
    Partial<Omit<ReturnType<typeof chooseModel>, 'reason'>> & { reason?: string | RegExp },
  ][] = [
    [
      'feature: the mode profile',
      { task: task() },
      { provider: 'claude', model: 'claude-opus-5-5', effort: 'medium', reason: 'mode profile' },
    ],
    ['no task: the mode profile', { task: null }, { model: 'claude-opus-5-5', reason: 'mode profile' }],
    // VM-1674: the chore rule is gone (it also caught large chores); size S picks the cheaper model.
    [
      'chore → the mode profile',
      { task: task({ type: 'chore' }) },
      { model: 'claude-opus-5-5', reason: 'mode profile' },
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
      { model: 'claude-opus-5-5', effort: 'high', reason: 'attempt 3 or later: more effort' },
    ],
    ['research → stronger model', { task: task({ type: 'research' }) }, { model: 'claude-opus-5-5', effort: 'high' }],
    ['architecture label → more effort', { task: task({ labels: ['architecture'] }) }, { effort: 'high' }],
    // VM-1674: no built-in budget rule (it was inert without budget.daily_usd); projects add their own.
    ['budget 85 % spent → unchanged', { task: task(), budgetPct: 85 }, { model: 'claude-opus-5-5' }],
    ['budget 50 % → unchanged', { task: task(), budgetPct: 50 }, { model: 'claude-opus-5-5' }],
    [
      'test mode: dev rules do not apply',
      { mode: 'test', task: task({ type: 'chore' }) },
      { model: 'claude-sonnet-5-5', effort: 'low', reason: 'mode profile' },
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
    const c = chooseModel({ mode: 'dev', config: DEFAULT_CONFIG, ...input });
    const { reason, ...rest } = expected;
    expect(c).toMatchObject(rest);
    if (reason instanceof RegExp) expect(c.reason).toMatch(reason);
    else if (reason) expect(c.reason).toBe(reason);
  });

  it('names the deciding rule with its conditions and change; an override or the profile names none (VM-1674)', () => {
    const small = chooseModel({ mode: 'dev', config: DEFAULT_CONFIG, task: task({ size: 'S' }) });
    const at = DEFAULT_CONFIG.model_policy.rules.findIndex((r) => r.reason === 'size S: cheaper model') + 1;
    expect(small.rule).toBe(`rule ${at}: modes dev · sizes S · providers claude → model claude-sonnet-5-5`);
    const budget = withConfig({
      model_policy: {
        ...DEFAULT_CONFIG.model_policy,
        rules: [{ when: { min_budget_pct: 80, min_attempts: 1 }, set: { effort: 'low' }, reason: 'budget' }],
      },
    });
    expect(chooseModel({ mode: 'dev', config: budget, task: task({ attempts: 1 }), budgetPct: 90 }).rule).toBe(
      'rule 1: ≥ 80 % of the daily budget · attempts ≥ 1 → effort low',
    );
    expect(chooseModel({ mode: 'dev', config: DEFAULT_CONFIG, task: task() }).rule).toBeUndefined();
    const override = { size: 'S' as const, model_override: { dev: 'claude-haiku-5-5' } };
    expect(chooseModel({ mode: 'dev', config: DEFAULT_CONFIG, task: task(override) }).rule).toBeUndefined();
  });

  it('near the limit: falls back per limits.on_limit, only when the fallback is usable', () => {
    const usable = (ok: Provider[]) => (p: Provider) => ok.includes(p);
    const fallback = withConfig({ limits: { ...DEFAULT_CONFIG.limits, on_limit: 'fallback' } });
    expect(chooseModel({ mode: 'dev', config: fallback, task: task(), usable: usable(['codex']) })).toEqual({
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'medium',
      reason: 'no usable claude account: fallback to codex (limits.on_limit fallback)',
    });
    // Fallback unusable too, or the policy waits/asks, or the mode has no fallback: unchanged.
    expect(chooseModel({ mode: 'dev', config: fallback, usable: usable([]) }).provider).toBe('claude');
    expect(chooseModel({ mode: 'dev', config: DEFAULT_CONFIG, usable: usable(['codex']) }).provider).toBe('claude');
    expect(chooseModel({ mode: 'test', config: fallback, usable: usable(['codex']) }).provider).toBe('claude');
    expect(chooseModel({ mode: 'dev', config: fallback, usable: usable(['claude', 'codex']) }).provider).toBe('claude');
  });

  it('rules may switch the provider (its profile from model_policy.providers) and are layered config', () => {
    const config = withConfig({
      model_policy: {
        ...DEFAULT_CONFIG.model_policy,
        rules: [{ when: { labels: ['codex'] }, set: { provider: 'codex' }, reason: 'labelled for codex' }],
      },
    });
    expect(chooseModel({ mode: 'dev', config, task: task({ labels: ['codex'] }) })).toEqual({
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'medium',
      reason: 'labelled for codex',
      rule: 'rule 1: labels codex → provider codex',
    });
    // A codex project: claude-only default rules do not touch it.
    const codex = withConfig({
      modes: { ...DEFAULT_CONFIG.modes, dev: { ...DEFAULT_CONFIG.modes.dev, provider: 'codex', model: 'gpt-6' } },
    });
    expect(chooseModel({ mode: 'dev', config: codex, task: task({ type: 'chore' }) })).toMatchObject({
      provider: 'codex',
      model: 'gpt-6',
      reason: 'mode profile',
    });
  });

  it('a provider switched without a model uses the provider profile model (task 317)', () => {
    const only = (provider: Provider, model: string) =>
      withConfig({ modes: { ...DEFAULT_CONFIG.modes, dev: { ...DEFAULT_CONFIG.modes.dev, provider, model } } });
    const c = chooseModel({ mode: 'dev', config: only('codex', 'claude-opus-5-5'), task: task() });
    expect(c).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'medium' });
    expect(c.reason).toMatch(/claude-opus-5-5 is a claude model: codex uses model_policy\.providers\.codex/);
    // An explicit codex model or an unknown custom model is kept.
    expect(chooseModel({ mode: 'dev', config: only('codex', 'gpt-6'), task: task() }).model).toBe('gpt-6');
    expect(chooseModel({ mode: 'dev', config: only('codex', 'my-local-model'), task: task() }).model).toBe(
      'my-local-model',
    );
    // The other way round, and for a task override of the wrong provider.
    expect(chooseModel({ mode: 'test', config: withConfig({}), task: task() }).model).toBe('claude-sonnet-5-5');
    expect(chooseModel({ mode: 'dev', config: only('claude', 'gpt-6'), task: task() }).model).toBe('claude-sonnet-5-5');
    expect(
      chooseModel({ mode: 'dev', config: only('codex', 'gpt-6'), task: task({ model_override: { dev: 'opus' } }) })
        .model,
    ).toBe('gpt-6-luna');
  });
});
