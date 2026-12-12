import { describe, expect, it } from 'vitest';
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
  settingsIndex,
  type SettingControlKind,
} from './meta.js';
import { DEFAULT_CONFIG, EFFORTS } from './schema.js';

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
  if (s instanceof z.ZodArray) {
    const el = unwrap(s.element as z.ZodType);
    if (el instanceof z.ZodObject) return ['json', 'policy_rules'];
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
    expect(leaves.map((l) => l.path)).toContain('modes.dev.effort');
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

  it('has no stale patterns', () => {
    // The pattern of every leaf, computed once: calling settingPattern per key x leaf took ~20 s under
    // parallel vitest load (VM-718).
    const used = new Set(leaves.map((l) => settingPattern(l.path)));
    // Keys inside a record leaf are listed per key too (`model_policy.providers.<p>.model`, task VM-100).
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
        expect(
          leaves.some((l) => l.path === (m.control as { providerPath: string }).providerPath),
          path,
        ).toBe(true);
      }
      if (m.nullLabel !== undefined) expect(schema.safeParse(null).success, `${path} nullLabel`).toBe(true);
    }
  });

  it('marks the danger switches and weakened isolation as dangerous, security keys at least careful', () => {
    for (const sw of DANGER_SWITCHES) expect(settingMeta(`controllers.${sw}`)?.risk).toBe('dangerous');
    for (const p of [
      'run_as.dev',
      'runtime.test',
      'network.merge.policy',
      'docker_in_run.enabled',
      'notifications.allow_approvals',
      'notifications.allow_approvals_channels.telegram',
      'terminal.network',
      'packages.agent_policy',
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

  it('keeps the Basic page small', () => {
    const basic = leaves.filter((l) => settingMeta(l.path)!.basic);
    expect(basic.length).toBeGreaterThanOrEqual(15);
    expect(basic.length).toBeLessThanOrEqual(30);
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

  it('shows parallel.tests (VM-183, VM-1608): a select, default beside_dev', () => {
    const entry = settingsIndex().find((e) => e.path === 'parallel.tests');
    expect(entry).toMatchObject({ default: 'beside_dev' });
    expect(settingMeta('parallel.tests')).toMatchObject({
      group: 'cadence',
      subgroup: 'tests',
      control: { kind: 'select' },
    });
    expect(DEFAULT_CONFIG.parallel.tests).toBe('beside_dev');
    expect(settingsIndex().some((e) => e.path === 'parallel.concurrent_test')).toBe(false);
  });

  it('shows parallel.test_sessions (VM-333): a slider 1–8, default 1', () => {
    const entry = settingsIndex().find((e) => e.path === 'parallel.test_sessions');
    expect(entry).toMatchObject({ default: 1 });
    expect(settingMeta('parallel.test_sessions')).toMatchObject({
      group: 'cadence',
      control: { kind: 'slider', min: 1, max: 8 },
    });
    expect(DEFAULT_CONFIG.parallel.test_sessions).toBe(1);
  });

  it('prefers exact patterns and fills placeholders', () => {
    expect(matchSettingPattern('inbox.auto_resolve_minutes.*.*', 'inbox.auto_resolve_minutes.question.low')).toEqual([
      'question',
      'low',
    ]);
    expect(matchSettingPattern('modes.*.effort', 'modes.dev.model')).toBeNull();
    expect(settingPattern('prompt_builder.extra')).toBe('prompt_builder.extra');
    expect(settingPattern('prompt_builder.dev.extra')).toBe('prompt_builder.*.extra');
    expect(settingPattern('guards.controller.api_calls')).toBe('guards.controller.api_calls');
    const m = settingMeta('modes.test.model')!;
    expect(m.label).toBe('Model (test runs)');
    expect(m.control).toEqual({ kind: 'model', providerPath: 'modes.test.provider' });
    expect(settingMeta('network.dev.policy')!.related).toEqual(['network.dev.allow']);
    expect(settingMeta('inbox.auto_resolve_minutes.blocked.urgent')!.label).toBe('Auto-resolve blocked (urgent)');
    expect(settingMeta('no.such.key')).toBeUndefined();
  });
});

describe('human labels (VM-734)', () => {
  it('provider names in labels, option labels for raw enums', () => {
    expect(settingMeta('model_policy.providers.claude.model')?.label).toBe('Model when switching to Claude');
    expect(settingMeta('model_policy.providers.codex.effort')?.label).toBe('Effort when switching to Codex');
    expect(settingMeta('ui.send_with')?.control).toMatchObject({
      labels: { enter: 'Enter', ctrl_enter: 'Ctrl+Enter' },
    });
    expect(settingMeta('notifications.channels')?.control).toMatchObject({
      labels: { webpush: 'Web push', telegram: 'Telegram', ntfy: 'ntfy' },
    });
  });
});
