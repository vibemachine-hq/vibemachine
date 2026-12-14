// Model policy (SPEC §17.23, task 175): table-driven rules, override, limit fallback, and the stamped reason.
import { DEFAULT_CONFIG, resolveConfig, type Config, type Provider, type Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { chatModel, chooseModel, variantModel, type ModelPolicyInput, type ProfileInput } from './model-policy.js';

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
    [
      'research → its row of the model table (VM-1957)',
      { task: task({ type: 'research' }) },
      { model: 'claude-opus-5-5', effort: 'high', reason: 'model table (research, claude)' },
    ],
    [
      'design → its row of the model table (VM-1957)',
      { task: task({ type: 'design' }) },
      { model: 'claude-opus-5-5', effort: 'high', reason: 'model table (design, claude)' },
    ],
    [
      'research size S: the size rule does not name research, the row stays (VM-1957)',
      { task: task({ type: 'research', size: 'S' }) },
      { model: 'claude-opus-5-5', effort: 'high', reason: /^model table \(research, claude\); the model rule "size S/ },
    ],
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
    // A design variant on another provider takes the design row's cell of that provider (VM-1957).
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

describe('chooseModel with a run profile (VM-1911): task > lane > rules > cell, pinned accounts', () => {
  const profile = (
    p: Partial<ProfileInput['profile']>,
    opts: Partial<Omit<ProfileInput, 'profile'>> = {},
  ): ProfileInput => ({
    source: 'task',
    key: 'VM-12',
    provider: null,
    account: null,
    ...opts,
    profile: { allow_fallback: false, ...p },
  });
  const usableOn =
    (providers: Provider[], accounts: string[] = []) =>
    (p: Provider, account?: string) =>
      providers.includes(p) && (account === undefined || accounts.includes(account));

  it('the profile sets only the fields it names, over the rule; the rule line stays while one of its changes does', () => {
    const c = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task({ size: 'S' }),
      profile: profile({ effort: 'max' }),
    });
    expect(c).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'max' });
    expect(c.profile).toBe('task VM-12 run profile: effort max');
    expect(c.reason).toMatch(/^task VM-12 run profile: effort max; under it: size S: cheaper model/);
    expect(c.rule).toMatch(/sizes S/);
    const both = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task({ size: 'S' }),
      profile: profile({ model: 'claude-haiku-5-5', effort: 'low' }),
    });
    expect(both).toMatchObject({ model: 'claude-haiku-5-5', effort: 'low' });
    expect(both.rule).toBeUndefined();
  });

  it('precedence: task profile > task model_override > lane profile > lane model > rules > cell', () => {
    const lane = profile({ model: 'claude-sonnet-5-5', effort: 'high' }, { source: 'lane', key: 'UI' });
    // Lane profile over the lane model and the cell.
    const l = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      laneModel: { model: 'claude-haiku-5-5', lane: 'UI' },
      profile: lane,
    });
    expect(l).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      profile: 'lane UI run profile: model claude-sonnet-5-5, effort high',
    });
    // A task's model_override wins over the lane profile's model; the lane's effort stays.
    const o = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task({ model_override: { dev: 'claude-haiku-5-5' } }),
      profile: lane,
    });
    expect(o).toMatchObject({ model: 'claude-haiku-5-5', effort: 'high' });
    // The task's own profile wins over its model_override.
    const t = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task({ model_override: { dev: 'claude-haiku-5-5' } }),
      profile: profile({ model: 'claude-opus-5-5' }),
    });
    expect(t).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium' });
    expect(t.reason).toMatch(/^task VM-12 run profile: model claude-opus-5-5; under it: task model_override/);
  });

  it('a pinned account picks its provider and is placed there; a rule does not switch a pinned provider', () => {
    const rules = withConfig({
      model_policy: {
        ...DEFAULT_CONFIG.model_policy,
        rules: [{ when: {}, set: { provider: 'claude' }, reason: 'claude always' }],
      },
    });
    const c = choose({
      mode: 'dev',
      config: rules,
      task: task(),
      profile: profile({ account: 'codex-b' }, { provider: 'codex', account: 'codex-b' }),
      usable: usableOn(['claude', 'codex'], ['codex-b']),
    });
    expect(c).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', account: 'codex-b' });
    expect(c.waiting).toBeUndefined();
    expect(c.profile).toBe('task VM-12 run profile: account codex-b');
  });

  it('a limited or invalid pinned account: the run waits, also with limits.on_limit fallback', () => {
    const fallback = withConfig({ limits: { ...DEFAULT_CONFIG.limits, on_limit: 'fallback' } });
    const c = choose({
      mode: 'dev',
      config: fallback,
      task: task(),
      profile: profile({ account: 'claude-b' }, { provider: 'claude', account: 'claude-b' }),
      // claude-a and codex could take it, claude-b cannot.
      usable: usableOn(['claude', 'codex'], ['claude-a']),
    });
    expect(c).toMatchObject({ provider: 'claude', account: 'claude-b' });
    expect(c.waiting).toBe(
      'account claude-b (task VM-12 run profile) cannot take the run and the profile allows no fallback',
    );
    // A pinned provider (`provider:codex`) without a usable codex account waits too.
    const p = choose({
      mode: 'dev',
      config: fallback,
      task: task(),
      profile: profile({ account: 'provider:codex' }, { provider: 'codex' }),
      usable: usableOn(['claude']),
    });
    expect(p.provider).toBe('codex');
    expect(p.account).toBeUndefined();
    expect(p.waiting).toMatch(/^any codex account \(task VM-12 run profile\) cannot take the run/);
  });

  it('allow_fallback: another account of the provider first, then the other provider', () => {
    const pin = profile(
      { account: 'claude-b', effort: 'max', allow_fallback: true },
      { provider: 'claude', account: 'claude-b' },
    );
    const same = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      profile: pin,
      usable: usableOn(['claude', 'codex'], ['claude-a']),
    });
    expect(same).toMatchObject({ provider: 'claude', effort: 'max' });
    expect(same.account).toBeUndefined();
    expect(same.waiting).toBeUndefined();
    expect(same.reason).toMatch(/account claude-b cannot take the run: another claude account \(allow_fallback\)$/);
    const other = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      profile: pin,
      usable: usableOn(['codex']),
    });
    expect(other).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'medium' });
    expect(other.reason).toBe(
      'account claude-b cannot take the run: fallback to codex, models.dev.codex (task VM-12 run profile allows a fallback)',
    );
    // Nothing usable: unchanged, placement refuses with its own reasons.
    const none = choose({ mode: 'dev', config: DEFAULT_CONFIG, task: task(), profile: pin, usable: usableOn([]) });
    expect(none).toMatchObject({ provider: 'claude' });
    expect(none.waiting).toBeUndefined();
  });

  it('a profile without a pin (effort only) keeps the limit policy of limits.on_limit', () => {
    const fallback = withConfig({ limits: { ...DEFAULT_CONFIG.limits, on_limit: 'fallback' } });
    const c = choose({
      mode: 'dev',
      config: fallback,
      task: task(),
      profile: profile({ effort: 'max' }),
      usable: usableOn(['codex']),
    });
    expect(c.provider).toBe('codex');
    expect(c.waiting).toBeUndefined();
  });

  it('a fallback to the other provider checks its cell like a direct choice: a mismatched cell takes the default (VM-1966)', () => {
    const config = resolveConfig({
      project: { models: { dev: { codex: { model: 'claude-opus-5-5' } } }, limits: { on_limit: 'fallback' } },
    }).config;
    const input = { mode: 'dev' as const, config, task: task(), usable: usableOn(['codex']) };
    const codexDefault = DEFAULT_CONFIG.models.dev.codex.model;
    const why = `model claude-opus-5-5 is a claude model: codex uses the default of models.dev.codex (${codexDefault})`;
    const direct = choose({ ...input, provider: 'codex' });
    expect(direct).toMatchObject({ provider: 'codex', model: codexDefault });
    expect(direct.reason).toContain(why);
    const byLimit = choose(input);
    expect(byLimit).toMatchObject({ provider: 'codex', model: codexDefault });
    expect(byLimit.reason).toMatch(/^no usable claude account: fallback to codex/);
    expect(byLimit.reason).toContain(why);
    const byProfile = choose({
      ...input,
      profile: profile({ account: 'provider:claude', allow_fallback: true }, { provider: 'claude' }),
    });
    expect(byProfile).toMatchObject({ provider: 'codex', model: codexDefault });
    expect(byProfile.reason).toContain(why);
    const byEffort = choose({ ...input, profile: profile({ effort: 'ultra' }), usable: usableOn(['claude', 'codex']) });
    expect(byEffort).toMatchObject({ provider: 'codex', model: codexDefault, effort: 'ultra' });
    expect(byEffort.reason).toContain(why);
  });

  it("an effort the provider's CLI does not accept moves the run to the provider that does, or it waits (VM-1965)", () => {
    const ultra = profile({ effort: 'ultra' });
    const moved = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      profile: ultra,
      usable: usableOn(['claude', 'codex']),
    });
    expect(moved).toMatchObject({ provider: 'codex', model: DEFAULT_CONFIG.models.dev.codex.model, effort: 'ultra' });
    expect(moved.waiting).toBeUndefined();
    expect(moved.reason).toMatch(
      /^task VM-12 run profile: effort ultra; Claude does not accept effort ultra .*: codex, models\.dev\.codex$/,
    );
    const waits = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      profile: ultra,
      usable: usableOn(['claude']),
    });
    expect(waits.waiting).toBe(
      'task VM-12 run profile asks for effort ultra: Claude does not accept effort ultra (one of low, medium, high, ' +
        'xhigh, max) and no Codex account can take the run',
    );
    // A pinned Claude provider is not switched: the run waits with the reason.
    const pinned = choose({
      mode: 'dev',
      config: DEFAULT_CONFIG,
      task: task(),
      profile: profile({ account: 'provider:claude', effort: 'ultra' }, { provider: 'claude' }),
      usable: usableOn(['claude', 'codex']),
    });
    expect(pinned).toMatchObject({
      provider: 'claude',
      waiting: expect.stringMatching(/^task VM-12 run profile asks for effort ultra: Claude does not accept/),
    });
    // An effort both accept stays where it is.
    expect(
      choose({
        mode: 'dev',
        config: DEFAULT_CONFIG,
        task: task(),
        profile: profile({ effort: 'max' }),
        usable: usableOn(['claude', 'codex']),
      }),
    ).toMatchObject({ provider: 'claude', effort: 'max' });
  });
});

describe('limit pacing takes the cheapest cell (VM-1809)', () => {
  const why = 'limit pacing: claude-a 5h window runs out about 16:26Z';
  const haikuMerge = withConfig({
    models: {
      ...DEFAULT_CONFIG.models,
      merge: { ...DEFAULT_CONFIG.models.merge, claude: { model: 'claude-haiku-5-5', effort: 'low' } },
    },
  });

  it('a dev run of an S task takes the cheapest of the dev, test and merge cells; M and L keep the dev cell', () => {
    const noRules = withConfig({ model_policy: { rules: [] } });
    const s = choose({ mode: 'dev', config: noRules, task: task({ size: 'S' }), pacing: why });
    expect(s).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5', effort: 'low' });
    expect(s.reason).toBe(`${why}: the cheapest cell models.test.claude (instead of model table (dev, claude))`);
    for (const size of ['M', 'L'] as const) {
      expect(choose({ mode: 'dev', config: noRules, task: task({ size }), pacing: why }).model).toBe('claude-opus-5-5');
    }
    expect(choose({ mode: 'dev', config: noRules, task: task({ size: 'S' }) }).model).toBe('claude-opus-5-5');
    // The default size-S rule already chose Sonnet: nothing cheaper, the rule's choice stays.
    const rule = choose({ mode: 'dev', config: DEFAULT_CONFIG, task: task({ size: 'S' }), pacing: why });
    expect(rule).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(rule.reason).toMatch(/^size S: cheaper model/);
  });

  it('merge and test runs take a cheaper cell when there is one; the same model is left as it was', () => {
    expect(choose({ mode: 'test', config: haikuMerge, pacing: why })).toMatchObject({
      model: 'claude-haiku-5-5',
      reason: `${why}: the cheapest cell models.merge.claude (instead of model table (test, claude))`,
    });
    const merge = choose({ mode: 'merge', config: DEFAULT_CONFIG, pacing: why });
    expect(merge).toMatchObject({ model: 'claude-sonnet-5-5', reason: 'model table (merge, claude)' });
  });

  it('a task override still wins; unpriced models (codex) are never switched; sessions are not paced', () => {
    const over = task({ size: 'S', model_override: { dev: 'claude-opus-5-5' } });
    expect(choose({ mode: 'dev', config: DEFAULT_CONFIG, task: over, pacing: why }).model).toBe('claude-opus-5-5');
    expect(choose({ mode: 'test', provider: 'codex', config: haikuMerge, pacing: why }).model).toBe('gpt-6-luna');
    expect(choose({ mode: 'dev', session: 'controller', config: haikuMerge, pacing: why }).reason).not.toContain(
      'pacing',
    );
  });
});

describe('task type rows of the model table (VM-1957)', () => {
  const research = task({ type: 'research' });
  const design = task({ type: 'design' });

  it('a research or design row set on the global or the project layer is the model their dev tasks get', () => {
    const global = resolveConfig({
      global: { models: { research: { claude: { model: 'claude-sonnet-5-5', effort: 'max' } } } },
    }).config;
    expect(choose({ mode: 'dev', config: global, task: research })).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'max',
      reason: 'model table (research, claude)',
    });
    // The design row and the dev row keep their values.
    expect(choose({ mode: 'dev', config: global, task: design })).toMatchObject({ model: 'claude-opus-5-5' });
    expect(choose({ mode: 'dev', config: global, task: task() })).toMatchObject({ effort: 'medium' });

    const project = resolveConfig({
      global: { models: { research: { claude: { model: 'claude-sonnet-5-5' } } } },
      project: {
        models: {
          research: { claude: { model: 'claude-haiku-5-5' } },
          design: { codex: { model: 'gpt-6', effort: 'high' } },
        },
      },
    }).config;
    expect(choose({ mode: 'dev', config: project, task: research })).toMatchObject({
      model: 'claude-haiku-5-5',
      effort: 'high',
    });
    expect(choose({ mode: 'dev', provider: 'codex', config: project, task: design })).toMatchObject({
      provider: 'codex',
      model: 'gpt-6',
      effort: 'high',
      reason: 'model table (design, codex)',
    });
    // A design variant on the other provider takes the design row's cell.
    const own = { provider: 'claude' as const, model: 'claude-opus-5-5', effort: 'high' as const };
    expect(variantModel(project, own, { name: 'b', provider: 'codex' })).toMatchObject({ model: 'gpt-6' });
  });

  it('rules: one naming the type still wins; others change only the effort; test runs use the test row', () => {
    const config = withConfig({
      models: {
        ...DEFAULT_CONFIG.models,
        research: { ...DEFAULT_CONFIG.models.research, claude: { model: 'claude-sonnet-5-5', effort: 'low' } },
      },
      model_policy: {
        rules: [
          {
            when: { types: ['research'], labels: ['deep'] },
            set: { model: 'claude-opus-5-5' },
            reason: 'deep research',
          },
          { when: { min_attempts: 2 }, set: { model: 'claude-haiku-5-5', effort: 'high' }, reason: 'retry' },
        ],
      },
    });
    expect(choose({ mode: 'dev', config, task: task({ type: 'research', labels: ['deep'] }) })).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'low',
      reason: /^deep research \(models\.research\.claude, rule 1: /,
    });
    expect(choose({ mode: 'dev', config, task: task({ type: 'research', attempts: 2 }) })).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'high',
      rule: 'rule 2: attempts ≥ 2 → effort high',
    });
    // A feature keeps the whole rule; a test run of a research task reads the test row.
    expect(choose({ mode: 'dev', config, task: task({ attempts: 2 }) })).toMatchObject({ model: 'claude-haiku-5-5' });
    expect(choose({ mode: 'test', config, task: research })).toMatchObject({ reason: 'model table (test, claude)' });
    // A research run recorded before VM-1839 reads the dev settings, now the research row.
    expect(choose({ mode: 'research' as never, config, task: research })).toMatchObject({ model: 'claude-sonnet-5-5' });
  });
});
