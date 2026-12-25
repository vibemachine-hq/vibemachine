// Texts of the shared catalogs that the UI shows name no task of VibeMachine's own backlog (VM-2638).
import { describe, expect, it } from 'vitest';
import { settingsIndex } from './config/meta.js';
import { CAPABILITIES } from './permissions.js';
import { INTEGRATION_EXTRA_SECRET_FIELDS, INTEGRATION_SETTING_FIELDS } from './schemas/integration.js';

/** The catalog's strings that carry a `VM-<n>`, by key. */
function backlogNumbers(catalog: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(catalog).flatMap(([key, value]) => {
    const text = JSON.stringify(value);
    const found = /.{0,40}\bVM-\d+/.exec(text);
    return found ? [`${key}: ${found[0]}`] : [];
  });
}

describe('UI texts of the shared catalogs', () => {
  it.each([
    ['settings', Object.fromEntries(settingsIndex().map((s) => [s.path, s]))],
    ['permissions', Object.fromEntries(CAPABILITIES.map((c) => [c.id, c]))],
    ['integration fields', INTEGRATION_SETTING_FIELDS],
    ['integration secrets', INTEGRATION_EXTRA_SECRET_FIELDS],
  ])('%s name no backlog task', (_name, catalog) => {
    expect(Object.keys(catalog).length).toBeGreaterThan(0);
    expect(backlogNumbers(catalog)).toEqual([]);
  });
});
