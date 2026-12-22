// The provider's model list merged into the maintained catalog (VM-2218).
import { describe, expect, it } from 'vitest';
import { findModel, searchModels, type CatalogModel } from './controls.js';
import { mergeModelCatalog, parseProviderModels, PROVIDER_MODEL_HINT } from './model-catalog.js';

const cm = (id: string, provider: 'claude' | 'codex' = 'claude'): CatalogModel => ({
  id,
  provider,
  name: id,
  hint: 'maintained',
  aliases: [],
});
const base = [cm('claude-opus-5-5'), cm('claude-haiku-5-5'), cm('gpt-6-luna', 'codex')];
const api = (id: string, created_at?: string) => ({ type: 'model', id, display_name: `Name ${id}`, created_at });
const merged = (...data: object[]) => mergeModelCatalog(parseProviderModels({ data })!, base);
const ids = (...data: object[]) => merged(...data).map((m) => m.id);
const current = [api('claude-opus-5-5', '2026-09-01T00:00:00Z'), api('claude-haiku-5-5', '2026-10-01T00:00:00Z')];

describe('model catalog from the provider (VM-2218)', () => {
  it('adds a new model after the maintained Claude ones, found by the pickers’ search', () => {
    const catalog = merged(...current, api('claude-opus-9', '2027-01-01T00:00:00Z'));
    expect(catalog.map((m) => m.id)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5', 'claude-opus-9', 'gpt-6-luna']);
    expect(findModel('claude-opus-9', 'claude', catalog)).toMatchObject({
      name: 'Name claude-opus-9',
      hint: PROVIDER_MODEL_HINT,
    });
    expect(searchModels('opus-9', null, catalog)).toHaveLength(1);
    expect(findModel('claude-opus-9')).toBeUndefined();
  });

  it('compares with the family: a new Opus older than the newest Haiku counts, an older Opus does not', () => {
    expect(ids(...current, api('claude-opus-9', '2026-09-15T00:00:00Z'))).toContain('claude-opus-9');
    expect(ids(...current, api('claude-opus-5', '2026-07-01T00:00:00Z'))).not.toContain('claude-opus-5');
    expect(ids(...current, api('claude-nova-1', '2026-09-15T00:00:00Z'))).toContain('claude-nova-1');
    expect(ids(...current, api('claude-nova-0', '2026-01-01T00:00:00Z'))).not.toContain('claude-nova-0');
  });

  it('keeps the maintained list for an empty answer, dated ids of maintained models and retired models', () => {
    expect(merged()).toBe(base);
    expect(merged(api('claude-haiku-5-5-20261001'), api('claude-opus-4-1'))).toBe(base);
    expect(ids(api('claude-opus-9'))).toContain('claude-opus-9');
  });

  it('reads only Claude models of a list', () => {
    expect(parseProviderModels({ error: {} })).toBeNull();
    expect(parseProviderModels(null)).toBeNull();
    expect(
      parseProviderModels({ data: [null, { id: 'other' }, { id: 'claude-x-1', max_input_tokens: 1000000 }] }),
    ).toEqual([
      { id: 'claude-x-1', display_name: 'claude-x-1', created_at: null, max_input_tokens: 1000000, max_tokens: null },
    ]);
  });
});
