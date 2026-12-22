// Retired settings of workflow v2 (VM-1601): every layer reads them as their mapping and names each change.
import { describe, expect, it } from 'vitest';
import { runTimings } from '../constants.js';
import { DEFAULT_CONFIG, pinKind, pinsOfKind } from './schema.js';
import {
  migrateConfigLayer,
  normalizeConfigLayer,
  RETIRED_MODEL_RULES,
  resolveConfig,
  validateConfigOverrides,
} from './merge.js';

describe('runTimings (VM-1601)', () => {
  it('derives min(30, ⌊limit/4⌋) and min(15, ⌊limit/4⌋)', () => {
    expect(runTimings(120)).toEqual({ min_minutes_for_new_task: 30, warn_before_minutes: 15 });
    expect(runTimings(60)).toEqual({ min_minutes_for_new_task: 15, warn_before_minutes: 15 });
    expect(runTimings(180)).toEqual({ min_minutes_for_new_task: 30, warn_before_minutes: 15 });
    expect(runTimings(30)).toEqual({ min_minutes_for_new_task: 7, warn_before_minutes: 7 });
    expect(runTimings(90)).toEqual({ min_minutes_for_new_task: 22, warn_before_minutes: 15 });
    expect(runTimings(3)).toEqual({ min_minutes_for_new_task: 0, warn_before_minutes: 0 });
  });
});

describe('migrateConfigLayer (VM-1601)', () => {
  it('drops every retired key with a note naming its value and why', () => {
    const layer = {
      alternation: { test_every_runs: 3, review_gate: false, test_review_threshold: 20 },
      schedule: { mode_windows: { test: ['22:00-06:00'], dev: [] }, work_windows: ['08:00-23:00'] },
      modes: {
        dev: { min_minutes_for_new_task: 40, warn_before_minutes: 10, max_run_minutes: 120 },
        test: { max_run_minutes: 180, min_minutes_for_new_task: 15 },
        merge: { warn_before_minutes: 15 },
      },
      duplicates: { window_minutes: 20 },
      runs: { background_hold_minutes: 20, leftover_grace_minutes: 3 },
      failures: { diagnoses_per_hour: 2, auto_diagnose: 'notify' },
    };
    const { doc, changes } = migrateConfigLayer(layer);
    expect(doc).toEqual({
      // VM-2126: the old review threshold is the review-queue limit again.
      workflow: { max_review_tasks: 20 },
      schedule: { work_windows: ['08:00-23:00'] },
      modes: { dev: { max_run_minutes: 120 }, test: { max_run_minutes: 180 } },
      failures: { auto_diagnose: 'notify' },
    });
    expect(changes.map((c) => c.note)).toEqual([
      '`alternation.test_every_runs` 3 dropped: the count trigger is gone; `workflow.mode` decides when test runs start',
      '`alternation.review_gate` false dropped: the review gate is `workflow.max_review_tasks` now (0 = off)',
      '`schedule.mode_windows.dev` [] dropped: mode windows are gone; `schedule.work_windows` still applies',
      '`schedule.mode_windows.test` [22:00-06:00] dropped: mode windows are gone; `schedule.work_windows` still applies',
      '`modes.dev.min_minutes_for_new_task` 40 dropped: derived from the run length (now 30)',
      '`modes.dev.warn_before_minutes` 10 dropped: derived from the run length (now 15)',
      // The layer's own run length counts: test 180 → 30.
      '`modes.test.min_minutes_for_new_task` 15 dropped: derived from the run length (now 30)',
      '`modes.merge.warn_before_minutes` 15 dropped: derived from the run length (now 7)',
      '`duplicates.window_minutes` 20 dropped: now fixed at 10',
      '`runs.background_hold_minutes` 20 dropped: now fixed at 10',
      '`runs.leftover_grace_minutes` 3 dropped: now fixed at 5',
      '`failures.diagnoses_per_hour` 2 dropped: now fixed at 6',
      '`alternation.test_review_threshold` 20 → `workflow.max_review_tasks` 20 (at this many tasks in review dev pauses and test runs start)',
    ]);
    expect(changes.find((c) => c.key === 'schedule.mode_windows.test')).toMatchObject({
      value: ['22:00-06:00'],
      use: 'schedule.work_windows',
    });
    expect(changes.find((c) => c.key === 'alternation.review_gate')?.use).toBe('workflow.max_review_tasks');
    expect(changes.find((c) => c.key === 'modes.dev.warn_before_minutes')?.use).toBe('modes.dev.max_run_minutes');
    // The input is not modified; a second pass changes nothing.
    expect(layer.alternation.review_gate).toBe(false);
    expect(migrateConfigLayer(doc)).toEqual({ doc, changes: [] });
  });

  it('drops old danger switch keys a patch or import still names (VM-1929: they are presets)', () => {
    const r = migrateConfigLayer({ controllers: { allow_all: null, allow_all_until: null, danger_repos: ['shop'] } });
    expect(r.doc).toEqual({ controllers: { danger_repos: ['shop'] } });
    expect(r.changes.map((c) => [c.key, c.use])).toEqual([
      ['controllers.allow_all', 'permissions_presets.allow_all'],
      ['controllers.allow_all_until', 'permissions_presets.allow_all'],
    ]);
    expect(validateConfigOverrides({ controllers: { allow_approvals: false } }).ok).toBe(true);
  });

  it('keeps a layer without retired keys as it is (same object), objects stored empty included', () => {
    const layer = { failures: {}, modes: { dev: { max_run_minutes: 60 } } };
    const r = migrateConfigLayer(layer);
    expect(r.doc).toBe(layer);
    expect(r.changes).toEqual([]);
    expect(migrateConfigLayer(null)).toEqual({ doc: null, changes: [] });
  });

  it('names the older mappings too: legacy resources, the main channel, retired registry/update keys', () => {
    const { doc, changes } = migrateConfigLayer({
      resources: { mem_limit_mb: 2048, cpus: 2, limits: { cpus: 4 } },
      updates: { channel: 'main', auto_apply: true },
      registry: { prebuild_node_images: false },
      schedule: { mode_windows: { $null: true } },
    });
    expect(doc).toEqual({ resources: { limits: { cpus: 4, memory_mb: 2048 } }, updates: { channel: 'prerelease' } });
    expect(changes.map((c) => c.note)).toEqual([
      '`registry.prebuild_node_images` false dropped: nodes no longer build images (VM-1581)',
      '`updates.auto_apply` true dropped: the self-update pipeline is gone (VM-1582)',
      '`schedule.mode_windows` null dropped: the setting is gone',
      '`updates.channel` main → prerelease (renamed, VM-1360)',
      '`resources.mem_limit_mb` 2048 → `resources.limits.memory_mb`',
      '`resources.cpus` 2 dropped: `resources.limits.cpus` is set in the same layer',
    ]);
  });

  it("drops the notification channels' own settings: they live on their integration rows (VM-1693)", () => {
    const { doc, changes } = migrateConfigLayer({
      notifications: {
        channels: ['webpush', 'telegram'],
        telegram: { bot_token_secret: 'TG_BOT', chat_id: '42' },
        smtp: { server: null },
      },
    });
    // The channels go into the table (VM-1734): every default route was on, so nothing is left.
    expect(doc).toEqual({});
    expect(changes.map((c) => c.note)).toEqual([
      "`notifications.telegram` dropped: the channel's settings moved to its `telegram` integration (Integrations › Notifications)",
      "`notifications.smtp` dropped: the channel's settings moved to its `smtp` integration (Integrations › Notifications)",
      '`notifications.channels` [webpush, telegram] dropped: a channel is on where the notification table (`notifications.routes`) ticks it (VM-1734); every routed channel was on, the table is unchanged',
    ]);
  });

  describe('notifications as one table (VM-1734)', () => {
    it('channels narrow the routes to the channels that were on; events the layer leaves out come from the defaults', () => {
      const { doc, changes } = migrateConfigLayer({
        notifications: {
          channels: ['telegram', 'ntfy-phone'],
          routes: { inbox_blocking: ['webpush', 'telegram', 'ntfy-phone'], inbox_question: ['ntfy'] },
        },
      });
      const layer = doc as { notifications: { routes: Record<string, string[]>; channels?: unknown } };
      expect(layer.notifications.channels).toBeUndefined();
      expect(layer.notifications.routes).toEqual({
        inbox_blocking: ['telegram', 'ntfy-phone'],
        inbox_question: [],
        // Web push was off: every default route to it goes.
        inbox_approval: [],
        run_failed: [],
        account_limit: [],
        node_offline: [],
        health: [],
        digest: [],
      });
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({ key: 'notifications.channels', use: 'notifications.routes' });
      expect(changes[0]!.note).toContain('`inbox_blocking` [webpush, telegram, ntfy-phone] → [telegram, ntfy-phone]');
      // The migrated layer is valid and delivers exactly what the old one did.
      expect(validateConfigOverrides(doc).ok).toBe(true);
    });

    it('no channel on: every event routes nowhere', () => {
      const { doc } = migrateConfigLayer({ notifications: { channels: [] } });
      const routes = (doc as { notifications: { routes: Record<string, string[]> } }).notifications.routes;
      expect(Object.values(routes).every((r) => r.length === 0)).toBe(true);
      expect(Object.keys(routes).sort()).toEqual(
        Object.entries(DEFAULT_CONFIG.notifications.routes)
          .filter(([, r]) => r.length > 0)
          .map(([e]) => e)
          .sort(),
      );
    });

    it('a null channels (a removed notify role) is dropped with a note', () => {
      const { doc, changes } = migrateConfigLayer({ notifications: { channels: null, digest_inbox: false } });
      expect(doc).toEqual({ notifications: { digest_inbox: false } });
      expect(changes[0]!.note).toBe('`notifications.channels` null dropped: the notification table decides (VM-1734)');
    });

    it('allow_approvals and its overrides become one flag per channel; a flag already set wins', () => {
      const { doc, changes } = migrateConfigLayer({
        notifications: {
          allow_approvals: false,
          allow_approvals_channels: { webpush: true, ntfy: null, telegram: null, slack: false },
          approvals: { telegram: true },
        },
      });
      expect(doc).toEqual({
        notifications: { approvals: { webpush: true, ntfy: false, telegram: true, slack: false } },
      });
      expect(changes.map((c) => c.key)).toEqual([
        'notifications.allow_approvals',
        'notifications.allow_approvals_channels',
      ]);
      expect(changes[0]!.note).toContain('`webpush` on, `ntfy` off, `slack` off');
      expect(changes[0]!.note).toContain('`notifications.approvals` already set `telegram`, kept');
      expect(validateConfigOverrides(doc).ok).toBe(true);
    });

    it('overrides without the general switch carry only what they set', () => {
      const { doc } = migrateConfigLayer({
        notifications: { allow_approvals_channels: { webpush: null, ntfy: false, telegram: null, slack: null } },
      });
      expect(doc).toEqual({ notifications: { approvals: { ntfy: false } } });
      const nothing = migrateConfigLayer({
        notifications: { allow_approvals_channels: { webpush: null, ntfy: null, telegram: null, slack: null } },
      });
      expect(nothing.doc).toEqual({});
      expect(nothing.changes[0]!.note).toContain('nothing to carry over');
    });

    it('a stored current layer is left as it is', () => {
      const layer = { notifications: { routes: { health: ['ntfy'] }, approvals: { ntfy: false } } };
      expect(migrateConfigLayer(layer)).toEqual({ doc: layer, changes: [] });
    });
  });

  it('drops every setting naming Gemini or OpenRouter, with a note each; the layer stays valid (VM-1726)', () => {
    const layer = {
      modes: {
        dev: { provider: 'gemini', model: 'gemini-4-hydrogen', effort: 'high' },
        research: { provider: 'openrouter', model: 'openrouter/moonshotai/kimi-k3' },
        test: { provider: 'codex' },
        design: {
          variants: [
            { name: 'a', provider: 'claude' },
            { name: 'b', provider: 'gemini' },
          ],
        },
      },
      controller: { model: 'google/gemini-4-neon', effort: 'low' },
      limits: { fallback: { dev: 'openrouter', test: 'claude' }, on_limit: 'fallback' },
      model_policy: {
        providers: { gemini: { model: 'gemini-4-neon' }, openrouter: { effort: 'low' }, codex: { model: 'gpt-5.5' } },
        rules: [
          { when: { providers: ['gemini'] }, set: { effort: 'low' }, reason: 'gemini cheap' },
          { when: { providers: ['claude', 'openrouter'] }, set: { effort: 'high' }, reason: 'both' },
          { when: { modes: ['dev'] }, set: { provider: 'openrouter' }, reason: 'to openrouter' },
          { when: { modes: ['test'] }, set: { model: 'claude-opus-5-5' }, reason: 'kept' },
        ],
      },
      integrations: { smoke_spend_cap_usd: { gemini: 2, openrouter: 0 }, health_minutes: 15 },
    };
    expect(validateConfigOverrides(layer).ok).toBe(true);
    const { doc, changes } = migrateConfigLayer(layer);
    // The model table (VM-1675) takes the efforts left (no provider left in their profile: both columns) and the codex
    // profile (the rows whose provider is not codex); the fallback provider goes.
    const high = { effort: 'high' };
    expect(doc).toEqual({
      // `modes.test.provider` goes too (VM-1906).
      models: {
        dev: { claude: high, codex: { effort: 'high', model: 'gpt-5.5' } },
        chat: { claude: high, codex: { effort: 'high', model: 'gpt-5.5' } },
        controller: { claude: { effort: 'low' }, codex: { effort: 'low', model: 'gpt-5.5' } },
        merge: { codex: { model: 'gpt-5.5' } },
      },
      // Research and design are task types of dev runs (VM-1840): the variants left move to their rules.
      task_types: { design: { variants: [{ name: 'a', provider: 'claude' }] } },
      limits: { on_limit: 'fallback' },
      model_policy: {
        rules: [
          { when: { providers: ['claude'] }, set: { effort: 'high' }, reason: 'both' },
          { when: { modes: ['test'] }, set: { model: 'claude-opus-5-5' }, reason: 'kept' },
        ],
      },
      integrations: { health_minutes: 15 },
    });
    expect(changes.map((c) => c.key)).toEqual([
      'model_policy.providers.gemini',
      'model_policy.providers.openrouter',
      'integrations.smoke_spend_cap_usd',
      'modes.dev.provider',
      'modes.dev.model',
      'modes.research.provider',
      'modes.research.model',
      'modes.design.variants.1',
      'controller.model',
      'limits.fallback.dev',
      'model_policy.rules',
      'model_policy.rules',
      'model_policy.rules',
      'modes.design.variants',
      'modes.dev.effort',
      'controller.effort',
      'model_policy.providers.codex',
      'limits.fallback.test',
      'modes.test.provider',
    ]);
    const notes = changes.map((c) => c.note);
    expect(notes).toContain(
      '`modes.dev.provider` gemini dropped: Gemini and OpenRouter were removed from VibeMachine (VM-1726); the provider of the layer below applies',
    );
    expect(notes).toContain(
      'the model rule "both": `when.providers` [claude, openrouter] → [claude] (Gemini and OpenRouter were removed from VibeMachine (VM-1726))',
    );
    expect(notes.filter((n) => n.includes('dropped: the model rule'))).toHaveLength(2);
    // Read like any stored layer: no retired provider survives, and a second pass changes nothing.
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
    const { config } = resolveConfig({ global: layer as never });
    expect('provider' in config.modes.dev).toBe(false);
    expect(Object.keys(config.models.dev)).toEqual(['claude', 'codex']);
  });

  it('drops registry.* with one notice and no values: the registry is the role and its row (VM-1695)', () => {
    const { doc, changes } = migrateConfigLayer({
      registry: { kind: 'external', url: 'https://ghcr.io', secret: 'GHCR_TOKEN' },
      integrations: { roles: { registry: 'registry' } },
    });
    expect(doc).toEqual({ integrations: { roles: { registry: 'registry' } } });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ key: 'registry', use: 'integrations.roles.registry' });
    expect(changes[0]!.note).toBe(
      '`registry` dropped: the registry is the `registry` role and its integration (Settings › Registry, Integrations › Registry)',
    );
    expect(changes[0]!.note).not.toContain('GHCR_TOKEN');
    // The retired prebuild switch keeps its own notice; the emptied object goes without a second one.
    const prebuild = migrateConfigLayer({ registry: { prebuild_node_images: false } });
    expect(prebuild.doc).toEqual({});
    expect(prebuild.changes.map((c) => c.key)).toEqual(['registry.prebuild_node_images']);
  });

  it('drops the ai role with a note: runs never read it (VM-1757)', () => {
    const { doc, changes } = migrateConfigLayer({
      integrations: { roles: { ai: ['claude-main'], notify: ['ops'] } },
    });
    expect(doc).toEqual({ integrations: { roles: { notify: ['ops'] } } });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ key: 'integrations.roles.ai', use: null });
    expect(changes[0]!.note).toContain("each AI account's allowed projects");
    expect(validateConfigOverrides({ integrations: { roles: { ai: [] } } })).toEqual({ ok: true, value: {} });
  });

  it('drops the research and design permission roles with a note each (an empty one silently): dev role (VM-1890)', () => {
    const { doc, changes } = migrateConfigLayer({
      permissions: { dev: { git: { push_own: 'deny' } }, research: { inbox: { read_project: 'deny' } }, design: {} },
      permissions_until: { research: { 'inbox.read_project': '2026-12-20T00:00:00Z' } },
    });
    expect(doc).toEqual({ permissions: { dev: { git: { push_own: 'deny' } } } });
    expect(changes.map((c) => [c.key, c.use])).toEqual([
      ['permissions.research', 'permissions.dev'],
      ['permissions_until.research', 'permissions_until.dev'],
    ]);
    expect(changes[0]!.note).toBe(
      '`permissions.research` {"inbox":{"read_project":"deny"}} dropped: research tasks run as dev runs and use the dev ' +
        'role (`permissions.dev`, Settings › Permissions); set what they need there (VM-1890)',
    );
    expect(migrateConfigLayer(doc).changes).toEqual([]);
    expect(validateConfigOverrides({ permissions: { research: { '*': 'allow' } } })).toEqual({ ok: true, value: {} });
  });

  it('every layer reads a stored layer with retired keys (global, project, mode, task)', () => {
    const old = { alternation: { review_gate: false }, schedule: { mode_windows: { dev: ['09:00-17:00'] } } };
    expect(validateConfigOverrides(old)).toEqual({ ok: true, value: {} });
    expect(normalizeConfigLayer(old)).toEqual({});
    const { config } = resolveConfig({
      global: old,
      project: { modes: { dev: { min_minutes_for_new_task: 5 } } },
      mode: { runs: { leftover_grace_minutes: 9 } },
      task: { duplicates: { window_minutes: 1 } },
    } as never);
    expect(config.cycle).toEqual({ max_hours: 4 });
    expect(config.modes.dev).not.toHaveProperty('min_minutes_for_new_task');
    expect(config).not.toHaveProperty('runs');
  });
});

describe('work cycle settings (VM-1606, proposal VM-1592 §4.5)', () => {
  it('alternation becomes cycle (max_hours only since VM-1786); dev/test max_tasks are dropped with notes', () => {
    const { doc, changes } = migrateConfigLayer({
      alternation: { test_review_threshold: 20, test_max_hours: 2, test_every_runs: 3 },
      prompt_builder: { dev: { max_tasks: null, ui_checks: 'off' }, test: { max_tasks: 5 } },
    });
    expect(doc).toEqual({
      cycle: { max_hours: 2 },
      workflow: { max_review_tasks: 20 },
      prompt_builder: { dev: { ui_checks: 'off' } },
    });
    expect(changes.map((c) => [c.key, c.use])).toEqual([
      ['alternation.test_every_runs', 'workflow.mode'],
      ['prompt_builder.dev.max_tasks', null],
      ['prompt_builder.test.max_tasks', null],
      ['alternation.test_review_threshold', 'workflow.max_review_tasks'],
      ['alternation.test_max_hours', 'cycle.max_hours'],
    ]);
    expect(changes[4]!.note).toBe(
      '`alternation.test_max_hours` 2 → `cycle.max_hours` (the longest dev phase of workflow.mode direct)',
    );
    expect(changes[2]!.note).toMatch(/a test pass verifies the tasks of its work cycle/);
  });

  it('cycle.size becomes workflow.max_review_tasks (VM-1786, VM-2126); a key set in the same layer wins', () => {
    const sized = migrateConfigLayer({ cycle: { size: 30, max_hours: 2 } });
    expect(sized.doc).toEqual({ cycle: { max_hours: 2 }, workflow: { max_review_tasks: 30 } });
    expect(sized.changes).toEqual([
      {
        key: 'cycle.size',
        value: 30,
        use: 'workflow.max_review_tasks',
        note: '`cycle.size` 30 → `workflow.max_review_tasks` 30 (at this many tasks in review dev pauses and test runs start)',
      },
    ]);
    expect(migrateConfigLayer({ cycle: { size: 7 } }).doc).toEqual({ workflow: { max_review_tasks: 7 } });
    // A limit set in the same layer wins; an invalid one is dropped.
    const both = migrateConfigLayer({ cycle: { size: 7 }, workflow: { max_review_tasks: 12, mode: 'parallel' } });
    expect(both.doc).toEqual({ workflow: { max_review_tasks: 12, mode: 'parallel' } });
    expect(both.changes[0]!.note).toBe('`cycle.size` 7 dropped: `workflow.max_review_tasks` is set in the same layer');
    expect(migrateConfigLayer({ alternation: { test_review_threshold: 'x' } }).doc).toEqual({});
    expect(migrateConfigLayer({ alternation: { test_max_hours: 3 }, cycle: { max_hours: 7 } }).changes[0]!.note).toBe(
      '`alternation.test_max_hours` 3 dropped: `cycle.max_hours` is set in the same layer',
    );
    expect(migrateConfigLayer({ alternation: { review_gate: true } }).doc).toEqual({});
    // vibe-machine's old layer: threshold 20, max_hours 2.
    const { config } = resolveConfig({
      project: { alternation: { test_review_threshold: 20, test_max_hours: 2 } },
    } as never);
    expect(config.cycle).toEqual({ max_hours: 2 });
    expect(config.workflow.max_review_tasks).toBe(20);
  });
});

describe('verification levels (VM-1602): the mapping table of proposal VM-1592 §4.6', () => {
  const dev = (old: Record<string, unknown>) => migrateConfigLayer({ prompt_builder: { dev: old } });
  const test = (old: Record<string, unknown>) => migrateConfigLayer({ prompt_builder: { test: old } });

  it('dev: the strongest old setting of the layer wins', () => {
    const level = (old: Record<string, unknown>) =>
      (dev(old).doc as { prompt_builder: { dev: Record<string, unknown> } }).prompt_builder.dev;
    expect(level({ allow_e2e: true })).toEqual({ verification: 'full' });
    expect(level({ full_gate: 'always' })).toEqual({ verification: 'full' });
    expect(level({ full_gate: 'if_code_changed', targeted_tests: false })).toEqual({ verification: 'full' });
    expect(level({ targeted_tests: false })).toEqual({ verification: 'minimal' });
    // The old defaults set no level: the Documents template's no covering tests + no gate stays minimal.
    expect(level({ targeted_tests: false, full_gate: 'never', ui_checks: 'off' })).toEqual({
      verification: 'minimal',
      ui_checks: 'off',
    });
    expect(level({ targeted_tests: true, verification: 'targeted', full_gate: 'never', allow_e2e: false })).toEqual({
      verification: 'targeted',
    });
    // vibe-machine (proposal §6): an explicit `full_gate: never` → targeted.
    expect(level({ full_gate: 'never', subagents: 2 })).toEqual({ verification: 'targeted', subagents: 2 });
    expect(level({ verification: 'full', full_gate: 'never' })).toEqual({ verification: 'full' });
  });

  it('dev: every old key gets a note; the one that set the level names it, full says it now includes e2e', () => {
    expect(dev({ allow_e2e: true, targeted_tests: true }).changes).toEqual([
      {
        key: 'prompt_builder.dev.targeted_tests',
        value: true,
        use: 'prompt_builder.dev.verification',
        note: '`prompt_builder.dev.targeted_tests` true merged into `prompt_builder.dev.verification` full',
      },
      {
        key: 'prompt_builder.dev.allow_e2e',
        value: true,
        use: 'prompt_builder.dev.verification',
        note:
          '`prompt_builder.dev.allow_e2e` true → `prompt_builder.dev.verification` full (the full gate including e2e, ' +
          'before each task goes to review)',
      },
    ]);
    expect(dev({ verification: 'full', full_gate: 'never' }).changes.map((c) => c.note)).toEqual([
      '`prompt_builder.dev.full_gate` never merged into `prompt_builder.dev.verification` full',
      '`prompt_builder.dev.verification` full now means the full gate including e2e before each task goes to review ' +
        '(was: the unit suite once)',
    ]);
    expect(dev({ targeted_tests: false }).changes.map((c) => c.note)).toEqual([
      '`prompt_builder.dev.targeted_tests` false → `prompt_builder.dev.verification` minimal',
    ]);
  });

  it('test: full_suite and browser_checks merge into test.verification full, with the notes of the table', () => {
    const r = test({ full_suite: 'when_review', browser_checks: 'never', may_write_tests: false });
    expect(r.doc).toEqual({ prompt_builder: { test: { may_write_tests: false, verification: 'full' } } });
    expect(r.changes.map((c) => c.note)).toEqual([
      '`prompt_builder.test.full_suite` when_review merged into `prompt_builder.test.verification` full (a test pass ' +
        'always has tasks to verify now, so when_review equals every_session)',
      '`prompt_builder.test.browser_checks` never merged into `prompt_builder.test.verification` full (browser ' +
        'checks run only when the project has a web UI)',
    ]);
    expect(test({ browser_checks: 'always' }).changes[0]!.note).toBe(
      '`prompt_builder.test.browser_checks` always merged into `prompt_builder.test.verification` full',
    );
    // An explicit new level in the same layer stays.
    expect(test({ full_suite: 'every_session', verification: 'queue' }).doc).toEqual({
      prompt_builder: { test: { verification: 'queue' } },
    });
  });

  it('layers without old keys are untouched; the result validates and migrating again changes nothing', () => {
    const fresh = { prompt_builder: { dev: { verification: 'minimal' }, test: { verification: 'queue' } } };
    expect(migrateConfigLayer(fresh)).toEqual({ doc: fresh, changes: [] });
    const once = migrateConfigLayer({
      prompt_builder: { dev: { allow_e2e: true }, test: { full_suite: 'every_session' } },
    }).doc;
    expect(validateConfigOverrides(once)).toMatchObject({ ok: true });
    expect(migrateConfigLayer(once).changes).toEqual([]);
    const { config } = resolveConfig({ project: { prompt_builder: { dev: { targeted_tests: false } } } } as never);
    expect(config.prompt_builder.dev.verification).toBe('minimal');
    expect(config.prompt_builder.test.verification).toBe('full');
  });
});

describe('work cycle as one setting (VM-1723; was VM-1608, VM-1642)', () => {
  it('parallel.dev_runs above 1 → workflow parallel with that maximum; test_sessions → max_merge_test_runs; notes', () => {
    const r = migrateConfigLayer({ parallel: { dev_runs: 4, tests: 'beside_dev', test_sessions: 2 } });
    expect(r.doc).toEqual({ workflow: { mode: 'parallel', max_dev_runs: 4, max_merge_test_runs: 2 } });
    expect(r.changes.map((c) => [c.key, c.use])).toEqual([
      ['parallel.dev_runs', 'workflow.mode'],
      ['parallel.dev_runs', 'workflow.max_dev_runs'],
      ['parallel.test_sessions', 'workflow.max_merge_test_runs'],
      ['parallel.tests', 'workflow.mode'],
    ]);
    expect(r.changes[0]!.note).toMatch(
      /^`parallel.dev_runs` 4 → `workflow.mode` .*parallel.* \(dev, merge and test runs at once\)$/,
    );
    expect(r.changes[3]!.note).toMatch(/`parallel.tests` .*beside_dev.* dropped: `workflow.mode` decides it/);
    expect(validateConfigOverrides(r.doc)).toMatchObject({ ok: true });
    expect(migrateConfigLayer(r.doc).changes).toEqual([]);
    // Read through the layers: an old project layer still sets the effective values.
    const cfg = resolveConfig({ project: { parallel: { dev_runs: 4, test_sessions: 2 } } } as never).config;
    expect(cfg.workflow).toEqual({ mode: 'parallel', max_dev_runs: 4, max_merge_test_runs: 2, max_review_tasks: 15 });
    expect(resolveConfig({} as never).config.workflow).toEqual({
      mode: 'direct',
      max_dev_runs: 8,
      max_merge_test_runs: 2,
      max_review_tasks: 15,
    });
  });

  it('dev_runs 1 → direct; a workflow key in the same layer wins; an empty parallel goes silently', () => {
    expect(migrateConfigLayer({ parallel: { dev_runs: 1 } }).doc).toEqual({ workflow: { mode: 'direct' } });
    const both = migrateConfigLayer({ parallel: { dev_runs: 4, test_sessions: 3 }, workflow: { max_dev_runs: 6 } });
    expect(both.doc).toEqual({ workflow: { max_dev_runs: 6, mode: 'parallel', max_merge_test_runs: 3 } });
    expect(both.changes.map((c) => c.note)).toContain(
      '`parallel.dev_runs` 4 dropped: `workflow.max_dev_runs` is set in the same layer',
    );
    expect(migrateConfigLayer({ parallel: {} })).toEqual({ doc: {}, changes: [] });
  });

  it('older keys chain through: concurrent_test, max_test_sessions and max_lanes end in workflow.*', () => {
    const off = migrateConfigLayer({ parallel: { concurrent_test: false, max_test_sessions: 3, max_lanes: 8 } });
    expect(off.doc).toEqual({ workflow: { mode: 'parallel', max_dev_runs: 8, max_merge_test_runs: 3 } });
    expect(off.changes.map((c) => c.key)).toEqual([
      'parallel.max_lanes',
      'parallel.concurrent_test',
      'parallel.max_test_sessions',
      'parallel.dev_runs',
      'parallel.dev_runs',
      'parallel.test_sessions',
      'parallel.tests',
    ]);
    expect(validateConfigOverrides(off.doc)).toMatchObject({ ok: true });
  });
});

describe('retired built-in model rules (VM-1674, part of VM-1660)', () => {
  it('drops stored copies of the chore and 80 % budget rules with a note each; own rules stay in order', () => {
    const own = { when: { types: ['chore'] }, set: { effort: 'low' }, reason: 'my chores' };
    const sizeS = {
      when: { modes: ['dev'], sizes: ['S'], providers: ['claude'] },
      set: { model: 'claude-sonnet-5-5' },
      reason: 'size S: cheaper model',
    };
    const layer = {
      model_policy: { rules: [RETIRED_MODEL_RULES[0]!.rule, own, sizeS, RETIRED_MODEL_RULES[1]!.rule] },
    };
    const { doc, changes } = migrateConfigLayer(layer);
    expect(doc).toEqual({ model_policy: { rules: [own, sizeS] } });
    expect(changes.map((c) => [c.key, c.use])).toEqual([
      ['model_policy.rules', null],
      ['model_policy.rules', null],
    ]);
    expect(changes[0]!.note).toBe(
      'the built-in model rule "chore: cheaper model" dropped: it also caught large chores; size S tasks get the cheaper model (VM-1659, VM-1660)',
    );
    expect(changes[1]!.note).toMatch(/"80 % of the daily budget spent: cheaper model" dropped: inert without/);
    // A rule that only looks alike (another reason or change) is the owner's: kept. Idempotent.
    const edited = { ...RETIRED_MODEL_RULES[0]!.rule, set: { model: 'claude-sonnet-5-5', effort: 'medium' } };
    const kept = { model_policy: { rules: [edited] } };
    expect(migrateConfigLayer(kept)).toEqual({ doc: kept, changes: [] });
    expect(migrateConfigLayer(doc).changes).toEqual([]);
  });

  it('drops stored copies of the research and design rules: the model table rows replace them (VM-1957)', () => {
    const [research, design] = RETIRED_MODEL_RULES.slice(2).map((r) => r.rule);
    expect(research).toMatchObject({ reason: 'research task: stronger model', when: { types: ['research'] } });
    const own = { when: { types: ['research'] }, set: { effort: 'max' }, reason: 'my research' };
    const { doc, changes } = migrateConfigLayer({ model_policy: { rules: [research, own, design] } });
    expect(doc).toEqual({ model_policy: { rules: [own] } });
    expect(changes.map((c) => c.note)).toEqual([
      'the built-in model rule "research task: stronger model" dropped: the model table\'s research row (`models.research`) sets the model of research tasks (VM-1957)',
      'the built-in model rule "design task: stronger model" dropped: the model table\'s design row (`models.design`) sets the model of design tasks (VM-1957)',
    ]);
    // What the rule gave is the row's default (the newer Opus since VM-2217).
    expect(resolveConfig({}).config.models.research.claude).toEqual({ model: 'claude-opus-5-6', effort: 'high' });
  });

  it('the defaults no longer hold them', () => {
    const reasons = resolveConfig({}).config.model_policy.rules.map((r) => r.reason);
    expect(reasons).not.toContain('chore: cheaper model');
    expect(reasons).not.toContain('80 % of the daily budget spent: cheaper model');
    expect(reasons).not.toContain('research task: stronger model');
    expect(reasons).not.toContain('design task: stronger model');
    expect(reasons).toContain('size S: cheaper model');
  });
});

describe('context thresholds (VM-1679)', () => {
  it('controller.refresh_after(_tokens) → the controllers context warning, tokens first, with notes', () => {
    const { doc, changes } = migrateConfigLayer({
      controller: { refresh_after: 0.7, refresh_after_tokens: 250_000, provider: 'codex' },
    });
    expect(doc).toEqual({
      context_limits: { controller: { warn: 250_000 }, global_controller: { warn: 250_000 } },
    });
    expect(changes.map((c) => c.key)).toEqual([
      'controller.refresh_after',
      'controller.refresh_after_tokens',
      'controller.provider',
    ]);
    expect(changes[0]!.note).toContain('superseded');
    expect(changes[1]!.note).toContain('`context_limits.controller.warn`, `context_limits.global_controller.warn`');
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
  });

  it('a share alone moves as the share ("60%", VM-1730); a warn set in the same layer wins; an emptied controller goes', () => {
    const { doc, changes } = migrateConfigLayer({
      controller: { refresh_after: 0.6 },
      context_limits: { controller: { warn: 0.5 } },
    });
    expect(doc).toEqual({ context_limits: { controller: { warn: '50%' }, global_controller: { warn: '60%' } } });
    expect(changes.map((c) => c.key)).toEqual(['controller.refresh_after', 'context_limits.controller.warn']);
    expect(changes[0]!.note).toContain('`context_limits.global_controller.warn`');
    const both = migrateConfigLayer({
      controller: { refresh_after: 0.6 },
      context_limits: { controller: { warn: 0.5 }, global_controller: { warn: 0.4 } },
    });
    expect(both.doc).toEqual({ context_limits: { controller: { warn: '50%' }, global_controller: { warn: '40%' } } });
    expect(both.changes[0]!.note).toContain('is set in the same layer');
    expect(resolveConfig({ global: doc as never }).config.context_limits.global_controller).toEqual({
      warn: '60%',
      critical: 700_000,
    });
  });

  it('context thresholds in one explicit unit: a bare fraction becomes a percentage, tokens stay (VM-1730)', () => {
    const { doc, changes } = migrateConfigLayer({
      context_limits: { dev: { warn: 0.4, critical: 0.925 }, test: { warn: 250_000, critical: null } },
    });
    expect(doc).toEqual({
      context_limits: { dev: { warn: '40%', critical: '92.5%' }, test: { warn: 250_000, critical: null } },
    });
    expect(changes.map((c) => [c.key, c.note])).toEqual([
      [
        'context_limits.dev.warn',
        '`context_limits.dev.warn` 0.4 → "40%" (a share of the context window, written as one; VM-1730)',
      ],
      [
        'context_limits.dev.critical',
        '`context_limits.dev.critical` 0.925 → "92.5%" (a share of the context window, written as one; VM-1730)',
      ],
    ]);
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
    // A bare fraction is read as its share (the migration runs first); a share without its unit, out of range, or
    // tokens below 1000 are refused.
    expect(validateConfigOverrides({ context_limits: { dev: { warn: 0.4 } } }).ok).toBe(true);
    for (const warn of ['40', '140%', '0%', 500]) {
      expect(validateConfigOverrides({ context_limits: { dev: { warn } } }).ok, String(warn)).toBe(false);
    }
  });
});

describe('one agent policy and one pin list (VM-1732)', () => {
  const COMMIT = 'a'.repeat(40); // a nixpkgs commit
  const vm = { packages: { project: ['docker-client', 'crane', 'gdb'], agent_policy: 'ask', pins: { gdb: COMMIT } } };

  it('packages.agent_policy → tools.agent_policy of the same layer, packages.pins → tools.pins, with notes', () => {
    const { doc, changes } = migrateConfigLayer({ ...vm, tools: { pins: { claude: '2.1.325' } } });
    expect(doc).toEqual({
      packages: { project: ['docker-client', 'crane', 'gdb'] },
      tools: { pins: { claude: '2.1.325', gdb: COMMIT }, agent_policy: 'ask' },
    });
    expect(changes.map((c) => [c.key, c.use])).toEqual([
      ['packages.agent_policy', 'tools.agent_policy'],
      ['packages.pins', 'tools.pins'],
    ]);
    expect(changes[0]!.note).toContain('`packages.agent_policy` ask → `tools.agent_policy`');
    expect(changes[1]!.note).toContain('one pin list');
    // The result validates, the effective config is the same, and migrating again changes nothing.
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
    const eff = resolveConfig({ project: vm as never }).config;
    expect(eff.tools.agent_policy).toBe('ask');
    expect(eff.tools.pins).toEqual({ gdb: COMMIT });
    expect(eff.packages.project).toEqual(['docker-client', 'crane', 'gdb']);
  });

  it("a layer's own tools.agent_policy and tools pins win; a stored null goes; an emptied packages goes", () => {
    const own = migrateConfigLayer({
      tools: { agent_policy: 'catalog', pins: { gdb: 'b'.repeat(40) } },
      packages: { agent_policy: 'allow', pins: { gdb: COMMIT } },
    });
    expect(own.doc).toEqual({ tools: { agent_policy: 'catalog', pins: { gdb: 'b'.repeat(40) } } });
    expect(own.changes[0]!.note).toContain('dropped: `tools.agent_policy` is set in the same layer');
    expect(own.changes[1]!.note).toContain('`tools.pins` already pinned `gdb`, kept');
    const nul = migrateConfigLayer({ tools: { agent_policy: null, require: ['playwright'] } });
    expect(nul.doc).toEqual({ tools: { require: ['playwright'] } });
    expect(nul.changes.map((c) => c.key)).toEqual(['tools.agent_policy']);
    // null next to the older key: the older key's value is the layer's policy.
    expect(migrateConfigLayer({ tools: { agent_policy: null }, packages: { agent_policy: 'allow' } }).doc).toEqual({
      tools: { agent_policy: 'allow' },
    });
  });

  it('the default is one policy (catalog) and tools.pins takes versions and commits, nothing else', () => {
    expect(resolveConfig({}).config.tools.agent_policy).toBe('catalog');
    expect(() =>
      validateConfigOverrides({ tools: { pins: { claude: '2.1.325', 'python3Packages.x': COMMIT } } }),
    ).not.toThrow();
    expect(validateConfigOverrides({ tools: { pins: { claude: '2.1.325', 'python3Packages.x': COMMIT } } }).ok).toBe(
      true,
    );
    expect(validateConfigOverrides({ tools: { pins: { claude: 'latest' } } }).ok).toBe(false);
    // A stored null is migrated on read, so an older layer stays valid.
    expect(validateConfigOverrides({ tools: { agent_policy: null } }).ok).toBe(true);
  });
});

describe('pinKind (VM-1732)', () => {
  it('tells a tool version from a nixpkgs commit', () => {
    expect(pinKind('2.1.325')).toBe('version');
    expect(pinKind('1.0.0-beta.2')).toBe('version');
    expect(pinKind('0dc498bfe49baeb18b0f9891e800b53bb2603193')).toBe('commit');
    expect(pinKind('latest')).toBeNull();
    expect(pinsOfKind({ claude: '2.1.325', gdb: 'c'.repeat(40) }, 'commit')).toEqual({ gdb: 'c'.repeat(40) });
    expect(pinsOfKind(undefined, 'version')).toEqual({});
  });
});

describe('research and design mode keys (VM-1840)', () => {
  it('move to task_types, a model rule and type guards; the other per-mode copies go; a notice each', () => {
    const layer = {
      modes: {
        dev: { max_run_minutes: 90 },
        research: { enabled: false, model: 'claude-sonnet-5-5', write_paths: ['notes/**'], max_tasks: 5 },
        design: { approval: 'controller', concurrency: 2, task_types: ['design'], max_run_minutes: 45 },
      },
      task_types: { design: { approval: 'none' } },
      guards: { run: { dev: { api_calls: 100 }, research: { tasks_created: 20, self_raise_max: 80 } } },
      network: { research: { policy: 'allowlist' }, dev: { policy: 'full' } },
      mcp: { design: ['playwright', 'figma'] },
      limits: { accounts: { research: ['acc-1'] }, fallback: { design: 'codex' } },
      prompt_builder: { research: { extra: 'Cite sources.' } },
      context_limits: { design: { warn: 1000 } },
      model_policy: {
        rules: [
          { when: { modes: ['research'] }, set: { effort: 'max' }, reason: 'deep research' },
          { when: { modes: ['dev', 'design'], labels: ['ui'] }, set: { effort: 'high' }, reason: 'ui' },
        ],
      },
    };
    const { doc, changes } = migrateConfigLayer(layer);
    expect(doc).toEqual({
      modes: { dev: { max_run_minutes: 90 } },
      task_types: {
        research: { write_paths: ['notes/**'], max_tasks: 5, guards: { tasks_created: 20, self_raise_max: 80 } },
        // The same layer's `task_types.design.approval` wins.
        design: { approval: 'none', concurrency: 2 },
      },
      guards: { run: { dev: { api_calls: 100 } } },
      network: { dev: { policy: 'full' } },
      // Objects the move emptied (mcp, limits, prompt_builder, context_limits) go.
      model_policy: {
        rules: [
          {
            when: { modes: ['dev'], types: ['research'] },
            set: { model: 'claude-sonnet-5-5' },
            reason: 'research task (was modes.research)',
          },
          { when: { modes: ['dev'], types: ['research'] }, set: { effort: 'max' }, reason: 'deep research' },
          { when: { modes: ['dev'], labels: ['ui'] }, set: { effort: 'high' }, reason: 'ui' },
        ],
      },
    });
    const notes = changes.map((c) => c.note);
    expect(notes).toEqual(
      expect.arrayContaining([
        '`modes.research.write_paths` [notes/**] → `task_types.research.write_paths` (research tasks are dev work)',
        '`modes.design.approval` controller dropped: `task_types.design.approval` is set in the same layer',
        '`modes.research.enabled` false dropped: research and design tasks are dev work (VM-1840); research and ' +
          'design tasks always follow their type rules in dev runs',
        '`modes.research` {"model":"claude-sonnet-5-5"} → a model rule for dev runs of research tasks in `model_policy.rules`',
        '`guards.run.research.self_raise_max` 80 → `task_types.research.guards.self_raise_max` (research tasks are dev work)',
        '`mcp.design` [playwright, figma] dropped: research and design tasks are dev work (VM-1840); `mcp.dev` applies to them',
        "`limits.accounts.research` [acc-1] dropped: every mode uses its provider's accounts by priority; the model table's other column is the limit fallback (VM-1728)",
      ]),
    );
    expect(changes.map((c) => c.key)).toEqual(
      expect.arrayContaining([
        'modes.design.task_types',
        'modes.design.max_run_minutes',
        'network.research',
        'prompt_builder.research',
        'context_limits.design',
        'limits.fallback.design',
        'model_policy.rules',
      ]),
    );
    // A valid layer that a second pass leaves alone; the effective config takes the moved values.
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
    const { config } = resolveConfig({ global: layer as never });
    expect(config.task_types.research).toMatchObject({ write_paths: ['notes/**'], max_tasks: 5 });
    expect(config.task_types.research.guards).toMatchObject({ tasks_created: 20, self_raise_max: 80, api_calls: 2000 });
    expect(config.task_types.design).toMatchObject({ approval: 'none', concurrency: 2 });
    expect(config.model_policy.rules[0]).toMatchObject({ when: { types: ['research'] } });
  });

  it('a model of the side mode in a layer without rules goes to its model table row, not a rules list (VM-2027)', () => {
    const { doc, changes } = migrateConfigLayer({
      modes: { design: { provider: 'codex', effort: 'high' }, research: { model: 'claude-sonnet-5-5' } },
      models: { design: { codex: { effort: 'low' } } },
    });
    // No rules list: the layer keeps inheriting the global (or built-in) rules. The provider picks the column and
    // goes (VM-1906); a cell the layer sets itself wins.
    expect(doc).toEqual({
      models: { design: { codex: { effort: 'low' } }, research: { claude: { model: 'claude-sonnet-5-5' } } },
    });
    expect(changes.map((c) => c.note)).toEqual(
      expect.arrayContaining([
        '`modes.design.effort` high dropped: `models.design` is set in the same layer',
        '`modes.design.provider` codex dropped: the provider of a run is the provider of the account it gets, by account priority (VM-1906, VM-1728)',
        '`modes.research.model` claude-sonnet-5-5 → `models.research.claude.model` (research tasks are dev work; the layer has no model rules of its own, so it keeps inheriting them)',
      ]),
    );
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
  });

  it('repairs a layer an earlier sweep gave the moved rule plus a copy of the built-in rules (VM-2027)', () => {
    const swept = {
      model_policy: {
        rules: [
          {
            when: { modes: ['dev'], types: ['research'] },
            set: { model: 'claude-sonnet-5-5' },
            reason: 'research task (was modes.research)',
          },
          ...structuredClone(DEFAULT_CONFIG.model_policy.rules),
        ],
      },
    };
    const { doc, changes } = migrateConfigLayer(swept);
    expect(doc).toEqual({ models: { research: { claude: { model: 'claude-sonnet-5-5' } } } });
    expect(changes[0]!.note).toMatch(/undone: the layer had no model rules of its own/);
    // A list the owner changed after the sweep is the owner's: left alone.
    const edited = structuredClone(swept);
    edited.model_policy.rules.pop();
    expect(migrateConfigLayer(edited).changes).toEqual([]);
    // A copy swept before VM-2217 still has the size S rule on Sonnet 5.5: still the built-ins.
    const older = structuredClone(swept);
    const sizeS = older.model_policy.rules.find((r) => r.reason === 'size S: cheaper model')!;
    sizeS.set = { ...sizeS.set, model: 'claude-sonnet-5-5' };
    expect(migrateConfigLayer(older).doc).toEqual({ models: { research: { claude: { model: 'claude-sonnet-5-5' } } } });
  });

  it('a layer without research or design keys is left as it is', () => {
    const layer = { modes: { dev: { max_run_minutes: 90 } }, network: { default: { policy: 'full' } } };
    expect(migrateConfigLayer(layer)).toEqual({ doc: layer, changes: [] });
  });
});

describe('model table (VM-1675)', () => {
  it('moves mode and controller models into the cell of the provider the layer names, with a note each', () => {
    const { doc, changes } = migrateConfigLayer({
      modes: { dev: { provider: 'codex', model: 'gpt-5.5', effort: 'high', max_run_minutes: 90 } },
      controller: { model: 'claude-sonnet-5-5' },
    });
    expect(doc).toEqual({
      // The provider still picked the column; it goes after the move (VM-1906).
      modes: { dev: { max_run_minutes: 90 } },
      models: {
        dev: { codex: { model: 'gpt-5.5', effort: 'high' } },
        // A chat ran on the dev profile.
        chat: { codex: { model: 'gpt-5.5', effort: 'high' } },
        // No provider in the layer: the model's own provider.
        controller: { claude: { model: 'claude-sonnet-5-5' } },
      },
    });
    expect(changes.map((c) => c.note)).toEqual([
      "`modes.dev.model` gpt-5.5 → `models.dev.codex.model` and `models.chat.codex.model` (the model table holds every mode's model and effort, VM-1675)",
      "`modes.dev.effort` high → `models.dev.codex.effort` and `models.chat.codex.effort` (the model table holds every mode's model and effort, VM-1675)",
      "`controller.model` claude-sonnet-5-5 → `models.controller.claude.model` (the model table holds every mode's model and effort, VM-1675)",
      '`modes.dev.provider` codex dropped: the provider of a run is the provider of the account it gets, by account priority (VM-1906, VM-1728)',
    ]);
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc).changes).toEqual([]);
  });

  it('a cell the layer sets wins; provider profiles fill the other column; the fallback provider goes', () => {
    const { doc, changes } = migrateConfigLayer({
      modes: { test: { model: 'claude-opus-5-5' } },
      models: { test: { claude: { model: 'claude-haiku-5-5' } } },
      model_policy: { providers: { codex: { model: 'gpt-5.5', effort: 'low' } } },
      limits: { on_limit: 'fallback', fallback: { dev: 'codex', test: 'none' } },
    });
    const codex = { model: 'gpt-5.5', effort: 'low' };
    expect(doc).toEqual({
      models: {
        test: { claude: { model: 'claude-haiku-5-5' }, codex },
        dev: { codex },
        merge: { codex },
        controller: { codex },
        chat: { codex },
      },
      limits: { on_limit: 'fallback' },
    });
    const notes = changes.map((c) => c.note);
    expect(notes[0]).toBe('`modes.test.model` claude-opus-5-5 dropped: `models.test` is set in the same layer');
    expect(notes).toContain(
      '`model_policy.providers.codex` {"model":"gpt-5.5","effort":"low"} → the codex cells of `models` (dev, test, merge, controller, chat) (the model table holds every mode\'s model and effort, VM-1675)',
    );
    expect(notes).toContain(
      "`limits.fallback.test` none dropped: with `limits.on_limit` fallback every mode now falls back to the other provider's cell of `models` (VM-1675)",
    );
    expect(changes.find((c) => c.key === 'limits.fallback.dev')?.use).toBeNull();
    // Read like a stored layer: the effective table has the moved cells, the rest from the defaults.
    const { config } = resolveConfig({ global: { modes: { dev: { model: 'claude-sonnet-5-5' } } } as never });
    expect(config.models.dev.claude).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(config.models.chat.claude.model).toBe('claude-sonnet-5-5');
    expect(config.models.dev.codex).toEqual(DEFAULT_CONFIG.models.dev.codex);
  });
});

describe('the provider follows the account (VM-1906)', () => {
  it('drops modes.<mode>.provider and controller.provider with a note each; a second pass changes nothing', () => {
    const { doc, changes } = migrateConfigLayer({
      modes: { dev: { provider: 'codex', max_run_minutes: 90 }, test: { provider: 'claude' } },
      controller: { provider: 'codex' },
    });
    expect(doc).toEqual({ modes: { dev: { max_run_minutes: 90 } } });
    expect(changes.map((c) => [c.key, c.value, c.use])).toEqual([
      ['modes.dev.provider', 'codex', null],
      ['modes.test.provider', 'claude', null],
      ['controller.provider', 'codex', null],
    ]);
    expect(changes[2]!.note).toBe(
      '`controller.provider` codex dropped: the provider of a run is the provider of the account it gets, by account priority (VM-1906, VM-1728)',
    );
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc)).toEqual({ doc, changes: [] });
  });

  it('a controller namespace stored empty goes silently; the effective config has no provider keys', () => {
    expect(migrateConfigLayer({ controller: {} })).toEqual({ doc: {}, changes: [] });
    const { config } = resolveConfig({ global: { modes: { merge: { provider: 'codex' } } } as never });
    expect(config.modes.merge).toEqual(DEFAULT_CONFIG.modes.merge);
    expect('provider' in config.modes.merge).toBe(false);
    expect('controller' in config).toBe(false);
  });
});

describe('account choice from account priority only (VM-1728)', () => {
  it('drops the account order, strategy, mode lists and reserved accounts with a note each; a second pass changes nothing', () => {
    const { doc, changes } = migrateConfigLayer({
      limits: {
        on_limit: 'fallback',
        account_order: ['claude-b', 'claude-a'],
        account_strategy: 'pace',
        accounts: { merge: ['claude-a'], default: ['claude-b'], dev: [] },
        reserved_accounts: ['claude-a'],
      },
    });
    expect(doc).toEqual({ limits: { on_limit: 'fallback' } });
    expect(changes.map((c) => [c.key, c.value, c.use])).toEqual([
      ['limits.account_order', ['claude-b', 'claude-a'], null],
      ['limits.account_strategy', 'pace', null],
      ['limits.accounts.merge', ['claude-a'], null],
      ['limits.accounts.default', ['claude-b'], null],
      ['limits.reserved_accounts', ['claude-a'], null],
    ]);
    expect(changes.map((c) => c.note)).toEqual([
      "`limits.account_order` [claude-b, claude-a] dropped: an account's priority (Settings › Accounts) picks among " +
        'the accounts of a provider (VM-1728); set the priorities to keep this order',
      '`limits.account_strategy` pace dropped: a run takes the usable account of the best priority, of several the ' +
        'one with the most headroom (VM-1728)',
      "`limits.accounts.merge` [claude-a] dropped: every mode uses its provider's accounts by priority; the model " +
        "table's other column is the limit fallback (VM-1728)",
      "`limits.accounts.default` [claude-b] dropped: every mode uses its provider's accounts by priority; the model " +
        "table's other column is the limit fallback (VM-1728)",
      '`limits.reserved_accounts` [claude-a] dropped: no account is reserved for a mode any more: every mode uses its ' +
        "provider's accounts by priority (VM-1728)",
    ]);
    expect(validateConfigOverrides(doc).ok).toBe(true);
    expect(migrateConfigLayer(doc)).toEqual({ doc, changes: [] });
  });

  it('empty lists go silently, an emptied limits object goes with them; the schema refuses the keys', () => {
    expect(
      migrateConfigLayer({ limits: { account_order: [], reserved_accounts: [], accounts: { dev: [], chat: [] } } }),
    ).toEqual({ doc: {}, changes: [] });
    expect(migrateConfigLayer({ limits: { account_order: [], on_limit: 'ask' } })).toEqual({
      doc: { limits: { on_limit: 'ask' } },
      changes: [],
    });
    // A patch is migrated before it is validated: the keys never reach the stored config.
    expect(validateConfigOverrides({ limits: { account_strategy: 'order' } }).ok).toBe(true);
    const { config } = resolveConfig({ global: { limits: { account_order: ['x'], on_limit: 'ask' } } as never });
    expect(config.limits).toEqual({ on_limit: 'ask', wait: DEFAULT_CONFIG.limits.wait, pacing: true });
  });
});
