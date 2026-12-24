// Settings control helpers (task 547): leaf schemas, inline validation messages, nullability, provider efforts.
import { describe, expect, it } from 'vitest';
import { EFFORTS } from './schema.js';
import {
  findModel,
  MODEL_CATALOG,
  MODEL_SUGGESTIONS,
  PROVIDER_EFFORTS,
  RETIRED_MODELS,
  retiredModel,
  retiredModelNotices,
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
    expect(validateSetting('models.dev.claude.effort', 'loud')).toMatch(/./);
    expect(validateSetting('modes.dev.max_run_minutes', -5)).toMatch(/./);
    expect(validateSetting('modes.dev.max_run_minutes', 90)).toBeNull();
    expect(validateSetting('unknown.key', 1)).toBeNull();
  });

  it('knows which keys take null', () => {
    expect(settingNullable('budget.daily_usd')).toBe(true);
    expect(settingNullable('models.dev.claude.model')).toBe(false);
    // A group's default row is checked like its modes (VM-2520).
    for (const u of ['low', 'normal', 'urgent']) {
      expect(settingNullable(`inbox.auto_resolve_minutes.default.${u}`), u).toBe(true);
    }
    expect(settingNullable('network.default.policy')).toBe(false);
    expect(validateSetting('inbox.auto_resolve_minutes.default.low', -5)).toMatch(/./);
    expect(validateSetting('network.default.policy', 'loud')).toMatch(/./);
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
    expect(searchModels('son').map((m) => m.id)).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-5']);
    expect(searchModels('sonnet 5.5', 'claude').map((m) => m.id)).toEqual(['claude-sonnet-5-5']);
    expect(searchModels('claude cheap').map((m) => m.id)).toEqual(['claude-haiku-5-5']);
    expect(searchModels('', 'codex').map((m) => m.id)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
    ]);
    expect(searchModels('opus', 'codex')).toEqual([]);
  });

  it('finds a model by id or alias, case-insensitively, within a provider', () => {
    expect(findModel('OPUS')?.id).toBe('claude-opus-5-6');
    expect(findModel('sonnet')?.id).toBe('claude-sonnet-5-6');
    // The newest models name the provider's default effort (VM-2217).
    expect(findModel('claude-opus-5-6')?.defaultEffort).toBe('medium');
    expect(findModel('claude-sonnet-5-6')?.defaultEffort).toBe('medium');
    expect(findModel('claude-haiku-5-5', 'claude')?.name).toBe('Claude Haiku 5.5');
    expect(findModel('claude-haiku-5-5', 'codex')).toBeUndefined();
    expect(findModel('my-finetune')).toBeUndefined();
  });
});

describe('current and retired models (VM-1725)', () => {
  it('offers exactly the current models of both providers', () => {
    expect([...MODEL_SUGGESTIONS.claude].sort()).toEqual(
      [
        'claude-fable-5-2',
        'claude-haiku-5-5',
        'claude-opus-5-6',
        'claude-sonnet-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
      ].sort(),
    );
    expect(MODEL_SUGGESTIONS.codex).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']);
  });

  it('keeps retired models out of the catalog and points each at a current model of its provider', () => {
    const ids = new Set(MODEL_CATALOG.map((m) => m.id));
    expect(new Set(RETIRED_MODELS.map((m) => m.id)).size).toBe(RETIRED_MODELS.length);
    for (const r of RETIRED_MODELS) {
      expect(ids.has(r.id), r.id).toBe(false);
      expect(findModel(r.use, r.provider)?.id, r.id).toBe(r.use);
    }
  });

  it('every default of the model table is a current model', () => {
    for (const e of settingsIndex().filter((x) => /^models\.[a-z]+\.(claude|codex)\.model$/.test(x.path))) {
      expect(findModel(String(e.default)), e.path).toBeDefined();
      expect(retiredModel(String(e.default)), e.path).toBeUndefined();
    }
  });

  it('names every place a config names a retired model', () => {
    expect(retiredModel(' GPT-5.5 ')?.use).toBe('gpt-6.2-sol');
    expect(retiredModel('gpt-6-luna')).toBeUndefined();
    expect(
      retiredModelNotices({
        models: { dev: { claude: { model: 'claude-opus-4-1' }, codex: { model: 'gpt-6-luna' } } },
        model_policy: { rules: [{ set: { model: 'gpt-5.4-mini' } }] },
        prompt: 'gpt-5.5 is mentioned in a sentence',
      }),
    ).toEqual([
      'models.dev.claude.model: claude-opus-4-1 is retired (retired 2026-08-05) — use claude-opus-5-6',
      'model_policy.rules[0].set.model: gpt-5.4-mini is retired (retired from Codex 2026-08-31) — use gpt-6-luna',
    ]);
    expect(retiredModelNotices({})).toEqual([]);
  });
});
