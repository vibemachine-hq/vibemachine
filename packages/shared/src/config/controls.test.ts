// Settings control helpers (task 547): leaf schemas, inline validation messages, nullability, provider efforts.
import { describe, expect, it } from 'vitest';
import { EFFORTS } from './schema.js';
import {
  findModel,
  MODEL_CATALOG,
  MODEL_SUGGESTIONS,
  PROVIDER_EFFORTS,
  searchModels,
  settingNullable,
  settingSchema,
  validateSetting,
} from './controls.js';
import { settingsIndex } from './meta.js';

describe('settings control helpers', () => {
  it('finds a schema for every leaf, and every default passes it', () => {
    for (const e of settingsIndex()) {
      expect(settingSchema(e.path), e.path).toBeDefined();
      expect(validateSetting(e.path, e.default), e.path).toBeNull();
    }
  });

  it('walks records by their value type and returns undefined for unknown paths', () => {
    expect(settingSchema('notifications.routes.run_failed')).toBeDefined();
    expect(settingSchema('modes.dev.nope')).toBeUndefined();
    expect(settingSchema('nope')).toBeUndefined();
  });

  it('reports the schema message for invalid values', () => {
    expect(validateSetting('modes.dev.effort', 'loud')).toMatch(/./);
    expect(validateSetting('modes.dev.max_run_minutes', -5)).toMatch(/./);
    expect(validateSetting('modes.dev.max_run_minutes', 90)).toBeNull();
    expect(validateSetting('unknown.key', 1)).toBeNull();
  });

  it('knows which keys take null', () => {
    expect(settingNullable('budget.daily_usd')).toBe(true);
    expect(settingNullable('modes.dev.model')).toBe(false);
  });

  it('provider efforts are config efforts; suggestions include the defaults', () => {
    for (const list of Object.values(PROVIDER_EFFORTS)) for (const e of list) expect(EFFORTS).toContain(e);
    expect(MODEL_SUGGESTIONS.claude).toContain('claude-opus-5-5');
    expect(MODEL_SUGGESTIONS.codex).toContain('gpt-6-luna');
  });
});

describe('model catalog (task 560)', () => {
  it('has unique ids, a hint for every model and the suggestions derived from it', () => {
    const ids = MODEL_CATALOG.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of MODEL_CATALOG) expect(m.hint.length, m.id).toBeGreaterThan(5);
    expect(MODEL_SUGGESTIONS.claude).toEqual(ids.filter((i) => i.startsWith('claude-')));
  });

  it('searches ids, names and aliases; every word must match', () => {
    expect(searchModels('son').map((m) => m.id)).toEqual([
      'claude-sonnet-5-5',
      'openrouter/anthropic/claude-sonnet-5.5',
    ]);
    expect(searchModels('son', 'claude').map((m) => m.id)).toEqual(['claude-sonnet-5-5']);
    // OpenRouter models (VM-1313) are found by vendor too.
    expect(searchModels('kimi', 'openrouter').map((m) => m.id)).toEqual(['openrouter/moonshotai/kimi-k3']);
    expect(searchModels('claude cheap').map((m) => m.id)).toEqual(['claude-haiku-5-5']);
    expect(searchModels('', 'codex').map((m) => m.id)).toEqual(['gpt-6-luna', 'gpt-5.5']);
    expect(searchModels('opus', 'codex')).toEqual([]);
  });

  it('finds a model by id or alias, case-insensitively, within a provider', () => {
    expect(findModel('OPUS')?.id).toBe('claude-opus-5-5');
    expect(findModel('claude-haiku-5-5', 'claude')?.name).toBe('Claude Haiku 5.5');
    expect(findModel('claude-haiku-5-5', 'codex')).toBeUndefined();
    expect(findModel('my-finetune')).toBeUndefined();
  });
});
