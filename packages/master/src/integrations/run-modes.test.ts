// Run modes of ai integrations (task VM-903, SPEC §17.44): the provider defaults, the write check and every config
// path that points a mode at a provider (modes.<m>.provider, controller.provider, limits.fallback, design variants,
// model_policy rules), plus account selection per mode.
import { aiRunModes, ExtensionRegistry, resolveConfig, RUN_MODES } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { AccountService } from '../accounts/service.js';
import type { MasterDatabase } from '../db/index.js';
import { syncLegacyIntegrations } from './legacy.js';
import { checkRunModes, IntegrationService } from './service.js';

describe('run modes of ai integrations (VM-903)', () => {
  it('defaults per provider; an own list wins; empty = default', () => {
    expect(aiRunModes('claude', null)).toEqual([...RUN_MODES]);
    expect(aiRunModes('codex', [])).toEqual([...RUN_MODES]);
    expect(aiRunModes('gemini', null)).toEqual(['chat', 'research', 'dev']);
    expect(aiRunModes('openrouter', undefined)).toEqual(['chat', 'research', 'dev']);
    expect(aiRunModes('ollama', null)).toEqual(['chat', 'research']);
    expect(aiRunModes('someday-ai', null)).toEqual(['chat', 'research', 'dev']);
    expect(aiRunModes('ollama', ['dev'])).toEqual(['dev']);
    for (const p of ['gemini', 'openrouter', 'ollama']) {
      for (const m of ['controller', 'test', 'merge'] as const) expect(aiRunModes(p, null)).not.toContain(m);
    }
  });

  it('writes: ai only, ordered, [] and null back to the default', () => {
    expect(checkRunModes(['ai'], undefined)).toBeUndefined();
    expect(checkRunModes(['ai'], ['research', 'dev', 'dev'])).toEqual(['dev', 'research']);
    expect(checkRunModes(['ai'], [])).toBeNull();
    expect(checkRunModes(['git'], null)).toBeNull();
    expect(() => checkRunModes(['git'], ['dev'])).toThrow(/ai integrations only/);
  });

  describe('config paths and selection', () => {
    let mdb: MasterDatabase;
    let service: IntegrationService;
    beforeEach(() => {
      mdb = memoryDb();
      service = new IntegrationService({ repos: mdb.repos, registry: new ExtensionRegistry() });
      mdb.repos.accounts.create({ provider: 'claude', name: 'max-a', kind: 'subscription', nodes: ['n1'] });
      mdb.repos.accounts.create({ provider: 'codex', name: 'cx', kind: 'subscription', nodes: ['n1'] });
      syncLegacyIntegrations(mdb);
    });
    afterEach(() => mdb.close());
    const narrow = (name: string, modes: (typeof RUN_MODES)[number][]) =>
      service.patch(name, { run_modes: modes }, undefined, 'owner');
    const paths = (global: Record<string, unknown>) =>
      service.modeProviderProblems(resolveConfig({ global: global as never }).config).map((p) => p.path);

    it('every path that points a mode at a provider is checked', () => {
      expect(paths({})).toEqual([]);
      narrow('cx', ['chat']);
      narrow('max-a', ['dev', 'test', 'merge', 'research', 'chat']); // no controller, no design
      expect(
        paths({
          modes: {
            design: { provider: 'claude', variants: [{ provider: 'codex' }, { provider: 'claude' }] },
          },
          limits: { fallback: { dev: 'codex', test: 'none' } },
          model_policy: { rules: [{ when: { modes: ['research'] }, set: { provider: 'codex' }, reason: 'r' }] },
        }),
      ).toEqual([
        'modes.design.provider',
        'controller.provider',
        'limits.fallback.dev',
        'modes.design.variants', // codex
        'modes.design.variants', // claude
        'model_policy.rules',
      ]);
      // A disabled integration restricts nothing (no enabled one of the provider is left).
      service.patch('cx', { enabled: false }, undefined, 'owner');
      expect(paths({ limits: { fallback: { dev: 'codex' } } })).toEqual([
        'modes.design.provider',
        'controller.provider',
      ]);
    });

    it('selection skips an account whose integration does not serve the mode; global_controller = controller', () => {
      const accounts = new AccountService({ db: mdb, repos: mdb.repos });
      const p = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
      const q = { provider: 'claude' as const, projectId: p.id, nodeId: 'n1' };
      narrow('max-a', ['chat', 'research']);
      expect(accounts.select({ ...q, mode: 'dev' })).toBeUndefined();
      expect(accounts.select({ ...q, mode: 'global_controller' })).toBeUndefined();
      expect(accounts.select({ ...q, mode: 'research' })?.name).toBe('max-a');
      // Without a mode (an owner check) nothing narrows.
      expect(accounts.select(q)?.name).toBe('max-a');
      narrow('max-a', ['controller']);
      expect(accounts.select({ ...q, mode: 'global_controller' })?.name).toBe('max-a');
    });
  });
});
