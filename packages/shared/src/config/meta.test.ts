import { describe, expect, it } from 'vitest';
import { NOTIFY_EVENTS } from './schema.js';
import { z } from 'zod';
import { DANGER_SWITCHES, SECURITY_CONFIG_PATHS } from './danger.js';
import {
  GATE_INFO,
  SETTING_GROUPS,
  SETTING_GROUP_IDS,
  SETTINGS_META,
  configLeaves,
  matchSettingPattern,
  providerOptions,
  settingMeta,
  settingPattern,
  settingScope,
  settingsIndex,
  withoutMasterOnly,
  type SettingControlKind,
} from './meta.js';
import { DEFAULT_CONFIG, EFFORTS } from './schema.js';
import { PROVIDERS } from '../schemas/common.js';

const leaves = configLeaves();

/** Strips nullable/optional wrappers. */
function unwrap(s: z.ZodType): z.ZodType {
  let cur = s;
  while (cur instanceof z.ZodNullable || cur instanceof z.ZodOptional) cur = cur.unwrap() as z.ZodType;
  return cur;
}

function allowed(schema: z.ZodType): SettingControlKind[] {
  const s = unwrap(schema);
  if (s instanceof z.ZodBoolean) return ['switch'];
  if (s instanceof z.ZodEnum) return ['select', 'provider', 'effort'];
  if (s instanceof z.ZodNumber) return ['slider', 'number', 'duration'];
  if (s instanceof z.ZodRecord || s instanceof z.ZodObject) return ['json'];
  // Tokens or a share of the context window (VM-1730).
  if (s instanceof z.ZodUnion) return ['context'];
  if (s instanceof z.ZodArray) {
    const el = unwrap(s.element as z.ZodType);
    if (el instanceof z.ZodObject) return ['json', 'policy_rules', 'intake_rules'];
    return ['chips', 'account', 'time_range', 'node', 'project', 'model'];
  }
  if (s.def.type === 'string') {
    return [
      'text',
      'model',
      'secret',
      'time',
      'time_range',
      'datetime',
      'cron',
      'timezone',
      'node',
      'git_provider',
      'project',
      'account',
    ];
  }
  throw new Error(`unexpected schema type ${s.constructor.name}`);
}

describe('setting metadata (task 546)', () => {
  it('walks every leaf of the config schema', () => {
    expect(leaves.length).toBeGreaterThan(150);
    expect(new Set(leaves.map((l) => l.path)).size).toBe(leaves.length);
    expect(leaves.map((l) => l.path)).toContain('models.dev.codex.effort');
    expect(leaves.map((l) => l.path)).toContain('vibem_mcp.tools.global_controller');
    expect(leaves.map((l) => l.path)).toContain('tools.policy');
  });

  it('every leaf has a label and a real description', () => {
    const missing = leaves.filter((l) => !settingMeta(l.path)).map((l) => l.path);
    expect(missing).toEqual([]);
    for (const { path } of leaves) {
      const m = settingMeta(path)!;
      expect(m.label.length, path).toBeGreaterThan(2);
      expect(m.description.length, `${path}: ${m.description}`).toBeGreaterThanOrEqual(40);
      expect(m.label + m.description, path).not.toMatch(/\{\d+\}/);
    }
  });

  it('labels name a role in words, never by its key (VM-2771)', () => {
    expect(settingMeta('permissions.workshop_chat')!.label).toBe('Permissions of workshop chats');
    expect(settingMeta('permissions_until.workshop_chat')!.label).toBe('Permission expiry of workshop chats');
    expect(settingMeta('permissions.global_controller')!.label).toBe('Permissions of the Controller');
    expect(settingMeta('vibem_mcp.tools.global_controller')!.label).toBe('VibeMachine tools (Controller)');
    const raw = leaves
      .map((l) => settingMeta(l.path)!.label)
      .filter((l) => /workshop_chat|_controller|parallel_test/.test(l));
    expect(raw).toEqual([]);
  });

  it('every key is marked "project too" or "whole master only" (VM-2840)', () => {
    const marks = ['project', 'master'];
    expect(Object.entries(SETTINGS_META).filter(([, m]) => !marks.includes(m.scope))).toEqual([]);
    expect(leaves.filter((l) => !marks.includes(settingScope(l.path) ?? '')).map((l) => l.path)).toEqual([]);
    // What the master's own code reads: a key it resolves with the project's layer somewhere is a project's key.
    for (const p of [
      'context.repo_map_tokens',
      'preview.ports',
      'placement.memory_mode',
      'git.push_max_mb',
      'mirrors.scan_allow',
      'guards.rate.run.burst',
      'vibem_mcp.tools.dev',
      'notifications.weekly_report.enabled',
    ])
      expect(settingScope(p), p).toBe('project');
    for (const p of [
      'db_health.wal_mb',
      'doctor.interval_hours',
      'git.poll_minutes',
      'preview.host',
      'notifications.routes.health',
      'guards.rate.owner.burst',
      'vibem_mcp.tools.global_controller',
      // Inside a record, also with a dot in its name.
      'tools.exclude.node.example',
    ])
      expect(settingScope(p), p).toBe('master');
    expect(settingScope('git')).toBeUndefined();
    expect(settingScope('nope.nothing')).toBeUndefined();
  });

  it('withoutMasterOnly drops the whole-master keys of a layer and names them (VM-2840)', () => {
    expect(
      withoutMasterOnly({
        git: { poll_minutes: 3 },
        tools: { policy: { claude: 'auto' }, project: ['nix:ffmpeg'] },
        limits: { wait: { max_hours: null } },
        gate_hooks: {},
      }),
    ).toEqual({
      layer: { tools: { project: ['nix:ffmpeg'] }, limits: { wait: { max_hours: null } }, gate_hooks: {} },
      dropped: ['git.poll_minutes', 'tools.policy'],
    });
  });

  it('has no stale patterns', () => {
    // The pattern of every leaf, computed once: calling settingPattern per key x leaf took ~20 s under
    // parallel vitest load (VM-718).
    const used = new Set(leaves.map((l) => settingPattern(l.path)));
    // Keys inside a record leaf are listed per key too (task VM-100).
    const records = leaves.filter((l) => unwrap(l.schema) instanceof z.ZodRecord).map((l) => `${l.path}.`);
    const stale = Object.keys(SETTINGS_META).filter((k) => !used.has(k) && !records.some((r) => k.startsWith(r)));
    expect(stale).toEqual([]);
  });

  it('controls match the schema types', () => {
    for (const { path, schema } of leaves) {
      const m = settingMeta(path)!;
      expect(allowed(schema), path).toContain(m.control.kind);
      const s = unwrap(schema);
      if (m.control.kind === 'select') {
        expect([...m.control.options].sort(), path).toEqual([...(s as z.ZodEnum).options].sort());
      }
      if (m.control.kind === 'effort') expect((s as z.ZodEnum).options, path).toEqual([...EFFORTS]);
      if (m.control.kind === 'provider') {
        expect([...(s as z.ZodEnum).options].sort(), path).toEqual([...providerOptions(m.control)].sort());
      }
      if (m.control.kind === 'chips' && m.control.descriptions) {
        // Suggested values of a free list (VM-870: gates), each with its line.
        expect(Object.keys(m.control.descriptions).sort(), path).toEqual([...(m.control.options ?? [])].sort());
      } else if (m.control.kind === 'chips' && m.control.options) {
        const el = unwrap((s as z.ZodArray).element as z.ZodType);
        // An enum list offers exactly its values; a free list of names suggests its options (VM-1352: notification
        // targets = the built-in channels or a notify integration's name).
        if (el instanceof z.ZodEnum) expect([...m.control.options].sort(), path).toEqual([...el.options].sort());
        else expect(el, path).toBeInstanceOf(z.ZodString);
      }
      if (m.control.kind === 'model' && m.control.providerPath) {
        // A config key holding the provider, or the provider itself (a column of the model table, VM-1675).
        const named = m.control.providerPath;
        expect(leaves.some((l) => l.path === named) || (PROVIDERS as readonly string[]).includes(named), path).toBe(
          true,
        );
      }
      if (m.nullLabel !== undefined) expect(schema.safeParse(null).success, `${path} nullLabel`).toBe(true);
    }
  });

  it('marks the danger switches and weakened isolation as dangerous, security keys at least careful', () => {
    for (const sw of DANGER_SWITCHES) {
      const key = sw === 'danger_mode' ? `controllers.${sw}` : `permissions_presets.${sw}`;
      expect(settingMeta(key)?.risk, key).toBe('dangerous');
    }
    for (const p of [
      'run_as.dev',
      'runtime.test',
      'network.merge.policy',
      'docker_in_run.enabled',
      'notifications.approvals.telegram',
      'terminal.network',
      'tools.agent_policy',
      'gates',
      'budget.daily_usd',
    ]) {
      expect(settingMeta(p)?.risk, p).toBe('dangerous');
    }
    for (const { path } of leaves) {
      if (SECURITY_CONFIG_PATHS.some((s) => path === s || path.startsWith(`${s}.`))) {
        expect(settingMeta(path)?.risk, path).not.toBe('normal');
      }
    }
  });

  it('keeps the Basic page small: its about ten controls (VM-1758)', () => {
    const basic = leaves.filter((l) => settingMeta(l.path)!.basic).map((l) => l.path);
    // A control per entry: the model table, the run access ladder and the notification table cover several keys.
    const control = (p: string) =>
      /^models\./.test(p)
        ? 'model table'
        : /^(runtime\.|docker_in_run\.enabled$|test_machines\.enabled$|full_access$)/.test(p)
          ? 'run access'
          : /^notifications\.routes\./.test(p)
            ? 'notification table'
            : p;
    expect([...new Set(basic.map(control))].sort()).toEqual([
      'budget.daily_usd',
      'guards.level',
      'limits.on_limit',
      'model table',
      'notification table',
      'run access',
      'schedule.quiet_hours',
      'schedule.timezone',
      'verification.level',
      'workflow.mode',
    ]);
  });

  it('uses known groups, each with at least one key', () => {
    expect(SETTING_GROUPS.map((g) => g.id)).toEqual([...SETTING_GROUP_IDS]);
    for (const g of SETTING_GROUP_IDS) {
      expect(
        leaves.some((l) => settingMeta(l.path)!.group === g),
        g,
      ).toBe(true);
    }
  });

  it('settingsIndex lists every leaf with its default', () => {
    const index = settingsIndex();
    expect(index.map((e) => e.path)).toEqual(leaves.map((l) => l.path));
    for (const e of index) {
      let v: unknown = DEFAULT_CONFIG;
      for (const k of e.path.split('.')) v = (v as Record<string, unknown>)[k];
      expect(e.default, e.path).toEqual(v);
      expect(e.default, e.path).not.toBeUndefined();
    }
  });

  it('gates are checkboxes over the shipped gates, each described (VM-870)', () => {
    expect(Object.keys(GATE_INFO)).toEqual(DEFAULT_CONFIG.gates);
    expect(settingMeta('gates')?.control).toMatchObject({
      kind: 'chips',
      options: DEFAULT_CONFIG.gates,
      labels: { push_public: 'Push to public remotes' },
      descriptions: { push_public: expect.stringContaining('mirrors') },
    });
  });

  it('shows the work cycle (VM-1723): a direct/parallel select and two sliders 1–8, no parallel.* keys', () => {
    expect(settingsIndex().find((e) => e.path === 'workflow.mode')).toMatchObject({ default: 'direct' });
    expect(settingMeta('workflow.mode')).toMatchObject({ group: 'cadence', control: { kind: 'select' } });
    for (const [key, def] of [
      ['workflow.max_dev_runs', 8],
      ['workflow.max_merge_test_runs', 2],
    ] as const) {
      expect(settingsIndex().find((e) => e.path === key)).toMatchObject({ default: def });
      expect(settingMeta(key)).toMatchObject({ group: 'cadence', control: { kind: 'slider', min: 1, max: 8 } });
    }
    expect(settingsIndex().some((e) => e.path.startsWith('parallel.'))).toBe(false);
    // VM-2126: the review-queue limit beside them, 0 = off.
    expect(settingsIndex().find((e) => e.path === 'workflow.max_review_tasks')).toMatchObject({ default: 15 });
    expect(settingMeta('workflow.max_review_tasks')).toMatchObject({
      group: 'cadence',
      // VM-1758: in the full Work cycle section, not on Basic.
      basic: false,
      control: { kind: 'number', min: 0, max: 500 },
    });
  });

  it('prefers exact patterns and fills placeholders', () => {
    expect(matchSettingPattern('inbox.auto_resolve_minutes.*.*', 'inbox.auto_resolve_minutes.question.low')).toEqual([
      'question',
      'low',
    ]);
    expect(matchSettingPattern('models.*.*.effort', 'models.dev.claude.model')).toBeNull();
    expect(settingPattern('models.dev.codex.model')).toBe('models.dev.*.model');
    expect(settingPattern('models.test.codex.model')).toBe('models.*.*.model');
    expect(settingPattern('prompt_builder.dev.forbid')).toBe('prompt_builder.*.forbid');
    expect(settingPattern('guards.controller.api_calls')).toBe('guards.controller.api_calls');
    const m = settingMeta('models.test.codex.model')!;
    expect(m.label).toBe('Model (test, Codex)');
    expect(m.control).toEqual({ kind: 'model', providerPath: 'codex' });
    expect(m.related).toEqual(['models.test.codex.effort', 'model_policy.rules']);
    expect(m.basic).toBe(false);
    expect(settingMeta('models.dev.claude.effort')).toMatchObject({ label: 'Effort (dev, Claude)', basic: true });
    expect(settingMeta('network.dev.policy')!.related).toEqual(['network.dev.allow']);
    expect(settingMeta('inbox.auto_resolve_minutes.blocked.urgent')!.label).toBe('Auto-resolve blocked (urgent)');
    expect(settingMeta('no.such.key')).toBeUndefined();
  });
});

describe('human labels (VM-734)', () => {
  it('provider names in labels, option labels for raw enums', () => {
    expect(settingMeta('models.controller.claude.model')?.label).toBe('Model (controller, Claude)');
    expect(settingMeta('models.chat.codex.effort')?.label).toBe('Effort (chat, Codex)');
    expect(settingMeta('ui.send_with')?.control).toMatchObject({
      labels: { enter: 'Enter', ctrl_enter: 'Ctrl+Enter' },
    });
    // The event in the table's words, not its key (VM-3019).
    expect(settingMeta('notifications.routes.run_failed')?.label).toBe('Channels for Run failed');
    for (const e of NOTIFY_EVENTS.filter((x) => x.includes('_')))
      expect(settingMeta(`notifications.routes.${e}`)?.description).not.toContain(`${e} events`);
    expect(settingMeta('notifications.routes.health')?.control).toMatchObject({
      labels: { webpush: 'Web push', telegram: 'Telegram', ntfy: 'ntfy' },
    });
  });
});
