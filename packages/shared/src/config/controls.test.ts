// Settings control helpers (task 547): leaf schemas, inline validation messages, nullability, provider efforts.
import { describe, expect, it } from 'vitest';
import { EFFORTS } from './schema.js';
import { MODEL_SUGGESTIONS, PROVIDER_EFFORTS, settingNullable, settingSchema, validateSetting } from './controls.js';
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
