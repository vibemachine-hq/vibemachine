import { describe, expect, it } from 'vitest';
import {
  applyMergePatch,
  ConfigValidationError,
  EXPLICIT_NULL,
  storedAsPatch,
  pruneEmptyObjects,
  getConfigPath,
  mergeConfig,
  overrideAtPath,
  resolveConfig,
  validateConfig,
  normalizeConfigLayer,
  validateConfigOverrides,
} from './merge.js';
import {
  ConfigSchema,
  DEFAULT_CONFIG,
  contextKind,
  contextThresholds,
  CONTEXT_FALLBACK_WINDOW,
  type ConfigOverrides,
} from './schema.js';

describe('defaults', () => {
  it('are a valid complete config', () => {
    expect(ConfigSchema.safeParse(DEFAULT_CONFIG).success).toBe(true);
  });

  it('match SPEC §5', () => {
    const c = DEFAULT_CONFIG;
    expect(c.modes.dev).toEqual({
      max_run_minutes: 120,
      finish_timeout_minutes: 30,
    });
    expect(c.modes.test).toEqual({
      max_run_minutes: 60,
      finish_timeout_minutes: 30,
    });
    expect(c.modes.merge).toEqual({
      max_run_minutes: 30,
      finish_timeout_minutes: 30,
    });
    // The model table (VM-1675): every session mode × provider.
    expect(c.models.dev).toEqual({
      claude: { model: 'claude-opus-5-6', effort: 'medium' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    });
    expect(c.models.test.claude).toEqual({ model: 'claude-sonnet-5-6', effort: 'low' });
    expect(c.models.merge.claude).toEqual({ model: 'claude-sonnet-5-6', effort: 'low' });
    expect(Object.keys(c.models)).toEqual(['dev', 'test', 'merge', 'controller', 'chat', 'research', 'design']);
    // The dev task types (VM-1957): what the retired built-in rules gave Claude, the dev cell for Codex.
    expect(c.models.research).toEqual({
      claude: { model: 'claude-opus-5-6', effort: 'high' },
      codex: { model: 'gpt-6-luna', effort: 'medium' },
    });
    expect(c.models.design).toEqual(c.models.research);
    expect(c.model_policy.rules.some((r) => r.when.types?.some((t) => t === 'research' || t === 'design'))).toBe(false);
    // Research and design are task types of dev runs (VM-1840): no mode profile, their rules by type.
    expect(Object.keys(c.modes)).toEqual(['dev', 'test', 'merge']);
    expect(c.task_types.research).toMatchObject({
      write_paths: ['docs/proposals/**', 'docs/research/**'],
      max_tasks: 3,
      guards: { tasks_created: 10, self_raise_max: 50 },
    });
    expect(c.task_types.design).toMatchObject({
      write_paths: ['docs/design/**'],
      approval: 'owner',
      concurrency: 1,
      variants: [],
    });
    // The provider follows the account (VM-1906): no provider setting, no controller namespace.
    expect('controller' in c).toBe(false);
    expect(c.models.controller.claude).toEqual({ model: 'claude-opus-5-6', effort: 'medium' });
    expect(c.context_limits.dev).toEqual({ warn: 300_000, critical: 600_000 });
    expect(c.context_limits.controller).toEqual({ warn: 400_000, critical: 700_000 });
    expect(c.context_limits.global_controller.warn).toBe(400_000);
    expect(c.cycle).toEqual({ max_hours: 4 });
    expect(c).not.toHaveProperty('alternation');
    expect(c.require_test_verification).toBe(true);
    expect(c.stall).toEqual({ limit: 3, cooldown_minutes: 60 });
    expect(c.limits.on_limit).toBe('wait');
    expect(c.limits).not.toHaveProperty('fallback');
    expect(c.limits.wait).toEqual({ max_hours: 6, then: 'ask' });
    expect(Object.keys(c.limits).sort()).toEqual(['on_limit', 'pacing', 'wait']);
    expect(c.budget).toEqual({ daily_usd: null, per_run_usd: null, task_cost_outlier: 3 });
    expect(c.placement.dev).toEqual({ require: {}, prefer: {} });
    expect(c.resources).toEqual({
      // null = node per-run max (VM-130); pids 4096 with a 1024 request (VM-758: a full gate peaked at 940)
      limits: { cpus: null, memory_mb: null, pids: 4096, disk_gb: 20, gpu: null },
      requests: { cpus: 1, memory_mb: 2048, pids: 1024, disk_gb: null },
      oom_retry: 'on',
    });
    expect(c.docker_in_run).toEqual({ enabled: false, mem_limit_mb: 2048 });
    expect(c.tools).toEqual({
      policy: { claude: 'auto', codex: 'auto' },
      check_interval_hours: 24,
      pins: {},
      require: [],
      preinstall: [],
      project: [],
      agent_policy: 'catalog',
      custom: {},
      conformance: 'on',
      skip: {},
      exclude: {},
    });
    expect(c.mcp).toEqual({
      dev: ['context7', 'gitea'],
      test: ['playwright', 'gitea'],
      merge: [],
      controller: ['vibem'],
      chat: ['vibem'],
    });
    // Controllers use the CLI; their MCP is the small structured-write set (task VM-854).
    for (const mode of ['controller', 'global_controller'] as const) {
      expect(c.vibem_mcp.tools[mode]).toEqual([
        'create_task',
        'update_task',
        'bulk_tasks',
        'add_task_attachments',
        'send_chat_files',
        'create_memory',
        'update_memory',
        'create_inbox_item',
        'answer_inbox_item',
        'add_inbox_message',
      ]);
    }
    // Chats hold a run token: only the writes it may call (VM-813).
    expect(c.vibem_mcp.tools.chat).toEqual([
      'create_task',
      'update_task',
      'add_task_attachments',
      'send_chat_files',
      'create_memory',
      'create_inbox_item',
      'add_inbox_message',
    ]);
    expect(c.vibem_mcp.tools.dev).toEqual(['tasks', 'memory', 'inbox', 'push_run']);
    expect(c.gates).toEqual(['publish', 'push_public', 'delete_data', 'hardware_write']);
    expect(c.schedule).toEqual({
      timezone: null,
      work_windows: [],
      quiet_hours: '23:00-08:00',
    });
    expect(c.inbox.auto_resolve_minutes.question).toEqual({ low: 1440, normal: 2880, urgent: null });
    expect(c.inbox.auto_resolve_minutes.assumption).toBe(2880);
    expect(c.inbox.pause_in_quiet_hours).toBe(false);
    expect(c.notifications).toEqual({
      urgent_bypass_quiet: true,
      approvals: { webpush: true, ntfy: true, telegram: true, slack: true },
      digest: '08:30',
      digest_inbox: true,
      weekly_report: { enabled: true, day: 'mon', time: '09:00', summary: 'off' },
      ui_url: null,
      watchdog: { enabled: true, after_minutes: 3 },
      routes: {
        inbox_blocking: ['webpush'],
        inbox_approval: ['webpush'],
        inbox_question: [],
        inbox_assumption: [],
        run_failed: ['webpush'],
        milestone_done: [],
        account_limit: ['webpush'],
        node_offline: ['webpush'],
        health: ['webpush'],
        digest: ['webpush'],
      },
    });
    expect(c.cluster).toEqual({ max_parallel_runs: 2, slice_hours: 4, scheduler: 'on', placement_wait_minutes: 15 });
  });

  it('resolve to the defaults with no layers, all from `default`', () => {
    const { config, explain } = resolveConfig();
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(explain.every((e) => e.source === 'default' && e.overridden.length === 0)).toBe(true);
  });
});

describe('mergeConfig', () => {
  it('merges objects deeply, later wins', () => {
    const out = mergeConfig({ a: { b: 1, c: 2 }, d: 3 }, { a: { c: 9 } });
    expect(out).toEqual({ a: { b: 1, c: 9 }, d: 3 });
  });

  it('replaces arrays instead of concatenating', () => {
    expect(mergeConfig({ gates: ['a', 'b'] }, { gates: ['c'] })).toEqual({ gates: ['c'] });
  });

  it('null replaces, undefined is skipped', () => {
    expect(mergeConfig({ x: 5, y: 1 }, { x: null, y: undefined })).toEqual({ x: null, y: 1 });
  });

  it('does not mutate inputs', () => {
    const base = { a: { b: [1] } };
    const over = { a: { b: [2] } };
    const out = mergeConfig(base, over);
    out.a.b.push(3);
    expect(base).toEqual({ a: { b: [1] } });
    expect(over).toEqual({ a: { b: [2] } });
  });

  it('replaces placement label maps whole', () => {
    const { config } = resolveConfig({
      global: { placement: { dev: { require: { arch: 'arm64', gpu: 'no' } } } },
      project: { placement: { dev: { require: { arch: 'amd64' } } } },
    });
    expect(config.placement.dev.require).toEqual({ arch: 'amd64' });
  });
});

describe('resolveConfig layering and provenance', () => {
  it('gives the same frozen result for the same layers and another one after a change (VM-3081)', () => {
    const layers = (hours: number) => ({ global: { cycle: { max_hours: hours } } });
    const first = resolveConfig(layers(3));
    expect(resolveConfig(layers(3))).toBe(first);
    expect(Object.isFrozen(first.config.cycle)).toBe(true);
    expect(resolveConfig(layers(5)).config.cycle.max_hours).toBe(5);
    expect(first.config.cycle.max_hours).toBe(3);
  });

  const layers = {
    global: { models: { dev: { claude: { effort: 'high' as const } } }, resources: { limits: { cpus: 3 } } },
    project: {
      models: { dev: { claude: { effort: 'low' as const, model: 'claude-sonnet-5-6' } } },
      gates: ['deploy'],
    },
    mode: { resources: { limits: { memory_mb: 4096 } } },
    task: { models: { dev: { claude: { effort: 'max' as const } } } },
  };

  it('applies global → project → mode → task', () => {
    const { config } = resolveConfig(layers);
    expect(config.models.dev.claude).toEqual({ model: 'claude-sonnet-5-6', effort: 'max' });
    expect(config.models.dev.codex).toEqual(DEFAULT_CONFIG.models.dev.codex);
    expect(config.resources).toEqual({
      limits: { memory_mb: 4096, cpus: 3, pids: 4096, disk_gb: 20, gpu: null },
      requests: DEFAULT_CONFIG.resources.requests,
      oom_retry: 'on',
    });
    expect(config.gates).toEqual(['deploy']);
    expect(config.modes.test).toEqual(DEFAULT_CONFIG.modes.test);
  });

  it('explains an empty gate_hooks as one entry with its default, a filled one by its leaves (VM-2824)', () => {
    const own = (r: ReturnType<typeof resolveConfig>) => r.explain.filter((e) => e.path.startsWith('gate_hooks'));
    const empty = { path: 'gate_hooks', value: {}, source: 'default', overridden: [] };
    expect(own(resolveConfig())).toEqual([empty]);
    expect(own(resolveConfig({ global: { gate_hooks: {} } }))).toEqual([empty]);
    const webhook = 'https://ci.example.com/hook';
    expect(own(resolveConfig({ project: { gate_hooks: { publish: { webhook } } } }))).toEqual([
      { path: 'gate_hooks.publish.webhook', value: webhook, source: 'project', overridden: [] },
    ]);
  });

  it('explains every leaf with its source and overridden values', () => {
    const { explain } = resolveConfig(layers);
    const byPath = new Map(explain.map((e) => [e.path, e]));
    expect(byPath.get('models.dev.claude.effort')).toEqual({
      path: 'models.dev.claude.effort',
      value: 'max',
      source: 'task',
      overridden: [
        { source: 'default', value: 'medium' },
        { source: 'global', value: 'high' },
        { source: 'project', value: 'low' },
      ],
    });
    expect(byPath.get('models.dev.claude.model')?.source).toBe('project');
    expect(byPath.get('resources.limits.cpus')?.source).toBe('global');
    expect(byPath.get('resources.limits.memory_mb')?.source).toBe('mode');
    expect(byPath.get('resources.limits.pids')).toMatchObject({ source: 'default', value: 4096, overridden: [] });
    expect(byPath.get('gates')).toMatchObject({ source: 'project', value: ['deploy'] });
    expect(byPath.get('placement.dev.require')).toMatchObject({ source: 'default', value: {} });
    // Every leaf of the effective config is explained exactly once.
    expect(new Set(explain.map((e) => e.path)).size).toBe(explain.length);
    for (const e of explain) {
      const { config } = resolveConfig(layers);
      expect(getConfigPath(config, e.path)).toEqual(e.value);
    }
  });

  it('skips null / missing layers', () => {
    expect(resolveConfig({ global: null, project: undefined }).config).toEqual(DEFAULT_CONFIG);
  });
});

describe('run resources (task 212)', () => {
  it('reads the pre-212 keys as limits in every layer; explicit limits in the same layer win', () => {
    const legacy = { resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 } } as unknown as ConfigOverrides;
    expect(resolveConfig({ project: legacy }).config.resources.limits).toEqual({
      memory_mb: 1024,
      cpus: 1,
      pids: 256,
      disk_gb: 20,
      gpu: null,
    });
    const both = { resources: { mem_limit_mb: 1024, limits: { memory_mb: 2048 } } } as unknown as ConfigOverrides;
    expect(resolveConfig({ global: both }).config.resources.limits.memory_mb).toBe(2048);
    expect(normalizeConfigLayer({ stall: { limit: 2 } })).toEqual({ stall: { limit: 2 } });
    expect(validateConfigOverrides(legacy).ok).toBe(true);
  });

  it('updates.channel main is read and written as prerelease (VM-1360)', () => {
    const old = { updates: { channel: 'main' } } as unknown as ConfigOverrides;
    expect(resolveConfig({ global: old }).config.updates.channel).toBe('prerelease');
    expect(validateConfigOverrides(old)).toMatchObject({ ok: true, value: { updates: { channel: 'prerelease' } } });
    expect(resolveConfig({}).config.updates.channel).toBe('stable');
    expect(validateConfigOverrides({ updates: { channel: 'nightly' } }).ok).toBe(false);
  });

  it('a stored registry.* is dropped, never an error (retired with VM-1581 and VM-1695)', () => {
    const old = { registry: { kind: 'builtin', prebuild_node_images: false } } as unknown as ConfigOverrides;
    expect(validateConfigOverrides(old)).toMatchObject({ ok: true, value: {} });
    expect(normalizeConfigLayer(old)).toEqual({});
    expect(resolveConfig({ global: old }).config).not.toHaveProperty('registry');
    expect(resolveConfig({ global: old }).config.integrations.roles.registry).toBe('builtin');
  });

  it('tool policies are auto, notify or manual per tool name (task 279)', () => {
    expect(validateConfigOverrides({ tools: { policy: { 'gitea-mcp': 'notify' } } }).ok).toBe(true);
    expect(validateConfigOverrides({ tools: { policy: { claude: 'sometimes' } } }).ok).toBe(false);
    expect(validateConfigOverrides({ tools: { policy: { 'Bad Name': 'auto' } } }).ok).toBe(false);
    expect(validateConfigOverrides({ tools: { check_interval_hours: 0 } }).ok).toBe(false);
    expect(resolveConfig({ global: { tools: { policy: { codex: 'manual' } } } }).config.tools.policy).toEqual({
      claude: 'auto',
      codex: 'manual',
    });
  });

  it('rejects non-positive amounts', () => {
    expect(validateConfigOverrides({ resources: { limits: { cpus: 0 } } }).ok).toBe(false);
    expect(validateConfigOverrides({ resources: { requests: { disk_gb: -1 } } }).ok).toBe(false);
    expect(validateConfigOverrides({ resources: { requests: { memory_mb: null } } }).ok).toBe(true);
  });
});

describe('validation', () => {
  it('accepts partial overrides', () => {
    expect(validateConfigOverrides({ stall: { limit: 5 } }).ok).toBe(true);
    expect(validateConfigOverrides({}).ok).toBe(true);
  });

  it('reports wrong types with dotted paths', () => {
    const r = validateConfigOverrides({
      models: { dev: { claude: { effort: 'turbo' } } },
      modes: { dev: { max_run_minutes: -1 } },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.path).sort()).toEqual(['models.dev.claude.effort', 'modes.dev.max_run_minutes']);
  });

  it('reports unknown keys with their path', () => {
    const r = validateConfigOverrides({ modes: { dev: { efort: 'low' } }, bogus: 1 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors).toEqual(
      expect.arrayContaining([
        { path: 'modes.dev.efort', message: 'unknown key' },
        { path: 'bogus', message: 'unknown key' },
      ]),
    );
  });

  it('rejects unknown modes and bad time formats', () => {
    const r = validateConfigOverrides({ mcp: { review: [] }, schedule: { quiet_hours: '25:00-08:00' } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => e.path).sort()).toEqual(['mcp.review', 'schedule.quiet_hours']);
  });

  it('allows null budgets and rejects non-positive ones', () => {
    expect(validateConfigOverrides({ budget: { daily_usd: null, per_run_usd: 2.5 } }).ok).toBe(true);
    expect(validateConfigOverrides({ budget: { daily_usd: 0 } }).ok).toBe(false);
  });

  it('requires every key in a complete config', () => {
    const r = validateConfig({ ...DEFAULT_CONFIG, stall: { limit: 3 } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors[0]?.path).toBe('stall.cooldown_minutes');
  });

  it('resolveConfig names the invalid layer', () => {
    try {
      resolveConfig({ project: { resources: { cpus: 'two' } } as never });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigValidationError);
      const err = e as ConfigValidationError;
      expect(err.layer).toBe('project');
      // The pre-212 key is read as resources.limits.cpus (task 212).
      expect(err.errors[0]?.path).toBe('resources.limits.cpus');
      expect(err.message).toContain('resources.limits.cpus');
    }
  });
});

describe('path helpers', () => {
  it('overrideAtPath builds a nested document that validates', () => {
    const doc = overrideAtPath('models.dev.claude.effort', 'high');
    expect(doc).toEqual({ models: { dev: { claude: { effort: 'high' } } } });
    expect(validateConfigOverrides(doc).ok).toBe(true);
  });

  it('getConfigPath reads values and returns undefined for missing paths', () => {
    expect(getConfigPath(DEFAULT_CONFIG, 'models.test.claude.model')).toBe('claude-sonnet-5-6');
    expect(getConfigPath(DEFAULT_CONFIG, 'models.nope.claude.model')).toBeUndefined();
  });
});

describe('explicit null in a layer (task 463)', () => {
  it('stores null for {"$null": true}; plain null still removes the key', () => {
    const stored = applyMergePatch(
      { schedule: { quiet_hours: '22:00-07:00' } },
      {
        schedule: { quiet_hours: EXPLICIT_NULL },
        notifications: { digest: { $null: true } },
      },
    );
    expect(stored).toEqual({ schedule: { quiet_hours: null }, notifications: { digest: null } });
    expect(pruneEmptyObjects(stored)).toEqual(stored);
    expect(applyMergePatch(stored, { schedule: { quiet_hours: null } })).toEqual({
      schedule: {},
      notifications: { digest: null },
    });
  });

  it('an explicit null turns a nullable key with a non-null default off, with provenance', () => {
    const r = resolveConfig({
      global: { schedule: { quiet_hours: null }, notifications: { digest: null } } as ConfigOverrides,
      project: { inbox: { auto_resolve_minutes: { question: { normal: null } } } } as ConfigOverrides,
    });
    expect(r.config.schedule.quiet_hours).toBeNull();
    expect(r.config.notifications.digest).toBeNull();
    expect(r.config.inbox.auto_resolve_minutes.question.normal).toBeNull();
    const e = r.explain.find((x) => x.path === 'schedule.quiet_hours');
    expect(e).toMatchObject({
      value: null,
      source: 'global',
      overridden: [{ source: 'default', value: '23:00-08:00' }],
    });
  });

  it('an explicit null on a non-nullable key is a validation error', () => {
    const doc = applyMergePatch({}, { git: { poll_minutes: EXPLICIT_NULL } });
    const v = validateConfigOverrides(doc);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors[0]?.path).toBe('git.poll_minutes');
  });

  it('storedAsPatch: a stored layer used as a patch arrives as it is, nulls included (VM-2246)', () => {
    const layer = { budget: { daily_usd: null }, gates: ['deploy', null], schedule: { quiet_hours: null, x: 1 } };
    expect(storedAsPatch(layer)).toEqual({
      budget: { daily_usd: EXPLICIT_NULL },
      gates: ['deploy', null],
      schedule: { quiet_hours: EXPLICIT_NULL, x: 1 },
    });
    expect(applyMergePatch({ budget: { daily_usd: 5 } }, storedAsPatch(layer))).toEqual(layer);
  });

  it('a marker with other keys is an ordinary object', () => {
    expect(applyMergePatch({}, { a: { $null: true, b: 1 } })).toEqual({ a: { $null: true, b: 1 } });
  });
});

describe('provider cells in a layer (task VM-100, VM-1675 model table)', () => {
  it('a layer sets one provider cell, even one field of it; the rest comes from below', () => {
    const layer = { models: { dev: { codex: { model: 'gpt-5.5' } } } };
    expect(validateConfigOverrides(layer).ok).toBe(true);
    expect(resolveConfig({ global: layer }).config.models.dev).toEqual({
      claude: { model: 'claude-opus-5-6', effort: 'medium' },
      codex: { model: 'gpt-5.5', effort: 'medium' },
    });
    expect(validateConfigOverrides({ models: { dev: { mistral: { model: 'x' } } } }).ok).toBe(false);
    expect(validateConfigOverrides({ models: { dev: { codex: { model: 'x', extra: 1 } } } }).ok).toBe(false);
  });
});

describe('contextThresholds (task VM-1679)', () => {
  it('takes tokens capped by a known window, a share of the window when ≤ 1, a 200k window when unknown', () => {
    const t = { warn: 400_000, critical: 700_000 };
    expect(contextThresholds(t, 1_000_000)).toEqual({ warn: 400_000, critical: 700_000 });
    // A 200k session: 80 % / 95 % of the window.
    expect(contextThresholds(t, 200_000)).toEqual({ warn: 160_000, critical: 190_000 });
    expect(contextThresholds(t, null)).toEqual({ warn: 400_000, critical: 700_000 });
    expect(contextThresholds({ warn: 0.5, critical: 0.9 }, 1_000_000)).toEqual({ warn: 500_000, critical: 900_000 });
    // VM-1730: a share is written "50%".
    expect(contextThresholds({ warn: '50%', critical: '92.5%' }, 1_000_000)).toEqual({
      warn: 500_000,
      critical: 925_000,
    });
    expect(contextThresholds({ warn: 0.5, critical: null }, null)).toEqual({
      warn: CONTEXT_FALLBACK_WINDOW / 2,
      critical: null,
    });
    // critical never below warn
    expect(contextThresholds({ warn: 300_000, critical: 0.1 }, 1_000_000)).toEqual({
      warn: 300_000,
      critical: 300_000,
    });
  });

  it("maps the internal project's controller to the global controller", () => {
    expect(contextKind('controller', true)).toBe('global_controller');
    expect(contextKind('controller')).toBe('controller');
    expect(contextKind('dev', true)).toBe('dev');
  });
});

describe('git.identity (VM-1337)', () => {
  it('defaults to the agent identity; a project layer overrides it', () => {
    expect(DEFAULT_CONFIG.git.identity).toEqual({ name: 'VibeMachine agent', email: 'agent@vibemachine.invalid' });
    const project = { git: { identity: { email: 'bot@shop.example' } } } as unknown as ConfigOverrides;
    const { config } = resolveConfig({ global: {}, project });
    expect(config.git.identity).toEqual({ name: 'VibeMachine agent', email: 'bot@shop.example' });
  });

  it('refuses invalid e-mails and names that would break a git config or an ident line', () => {
    const ok = (identity: Record<string, string>) => validateConfigOverrides({ git: { identity } }).ok;
    expect(ok({ name: 'Shop Bot', email: 'bot@shop.example' })).toBe(true);
    expect(ok({ name: "O'Neil; #1", email: 'a.b+c@mail.example.org' })).toBe(true);
    for (const email of [
      'bot',
      'bot@',
      '@shop.example',
      'bot@shop',
      'a b@shop.example',
      'a@b@c.example',
      '<a@b.example>',
    ])
      expect(ok({ email }), email).toBe(false);
    for (const name of ['', '   ', 'a\nb', 'Bot <x>', 'a"b', 'a\\b'])
      expect(ok({ name }), JSON.stringify(name)).toBe(false);
  });
});

describe('attachment limits (task VM-2106)', () => {
  it('accepts 100 MB per file and 200 MB per message (up to 100 and 1024); images stay within 24 MB', () => {
    const at = (attachments: object) =>
      resolveConfig({ global: { attachments } as ConfigOverrides }).config.attachments;
    expect(at({ file_max_mb: 100, total_max_mb: 200 })).toMatchObject({ file_max_mb: 100, total_max_mb: 200 });
    expect(at({ total_max_mb: 1024 }).total_max_mb).toBe(1024);
    // What `vibem config set attachments.file_max_mb 100 --global` validates (it was refused at 24 before).
    expect(validateConfigOverrides({ attachments: { file_max_mb: 100, total_max_mb: 200 } }).ok).toBe(true);
    const refused = (attachments: object) => JSON.stringify(validateConfigOverrides({ attachments }));
    expect(refused({ file_max_mb: 101 })).toMatch(/"ok":false.*file_max_mb/);
    expect(refused({ total_max_mb: 1025 })).toMatch(/"ok":false.*total_max_mb/);
    expect(refused({ image_max_mb: 25 })).toMatch(/"ok":false.*image_max_mb/);
  });
});
