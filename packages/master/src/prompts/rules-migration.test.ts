// The Rules page (VM-1735): additional instructions move from the config into versioned rules prompts, runs keep
// the same prompt text, and the owner gets one notice.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HARNESS_DEFAULTS } from './harness.js';
import { effectiveHarness } from './preview.js';
import { migrateRules, rulesMigrationNeeded, splitRuleExtras } from './rules-migration.js';
import { PromptService } from './service.js';

/** The harness text the additional instructions produced before VM-1735 (blocks in this order and wording). */
const before = (mode: 'dev' | 'test' | 'merge', blocks: [label: string, text: string][]) =>
  `${[HARNESS_DEFAULTS[mode].trimEnd(), ...blocks.map(([l, t]) => `## Additional instructions (${l})\n${t}`)].join('\n\n')}\n`;

describe('splitRuleExtras', () => {
  it('takes every extra out of a layer and drops the objects it empties', () => {
    expect(
      splitRuleExtras({
        prompt_builder: { extra: ' All. ', dev: { extra: 'Dev.', subagents: 2 }, test: { extra: null }, merge: {} },
        gates: ['publish'],
      }),
    ).toEqual({
      layer: { prompt_builder: { dev: { subagents: 2 }, merge: {} }, gates: ['publish'] },
      rules: [
        { name: 'rules', key: 'prompt_builder.extra', body: 'All.' },
        { name: 'rules.dev', key: 'prompt_builder.dev.extra', body: 'Dev.' },
      ],
    });
    expect(splitRuleExtras({ prompt_builder: { extra: '' } })).toEqual({ layer: {}, rules: [] });
    expect(splitRuleExtras({ prompt_builder: { dev: { subagents: 1 } } })).toEqual({ layer: null, rules: [] });
    expect(splitRuleExtras(null)).toEqual({ layer: null, rules: [] });
  });
});

describe('migrateRules (VM-1735)', () => {
  let mdb: MasterDatabase;
  beforeEach(() => {
    mdb = memoryDb();
  });
  afterEach(() => mdb.close());

  it('moves global and project instructions into rules prompts; runs get the same text', () => {
    mdb.repos.config.put({ prompt_builder: { extra: 'Global rule.', test: { verification: 'queue' } } } as never);
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.projects.update(shop.id, {
      config_overrides: {
        prompt_builder: { extra: 'Project rule.', test: { extra: 'Test rule.' }, merge: { extra: 'Merge rule.' } },
      },
    } as never);
    const plain = mdb.repos.projects.create({ slug: 'plain', name: 'Plain' });
    expect(rulesMigrationNeeded(mdb)).toBe(true);

    const report = migrateRules(mdb, () => Date.parse('2026-12-14T00:00:00Z'));
    expect(report.moved).toEqual([
      { layer: 'global', rules: [{ name: 'rules', key: 'prompt_builder.extra', body: 'Global rule.' }] },
      {
        layer: 'project Shop',
        rules: [
          { name: 'rules', key: 'prompt_builder.extra', body: 'Project rule.' },
          { name: 'rules.test', key: 'prompt_builder.test.extra', body: 'Test rule.' },
          { name: 'rules.merge', key: 'prompt_builder.merge.extra', body: 'Merge rule.' },
        ],
      },
    ]);
    // The keys left the config; the other options stay.
    expect(mdb.repos.config.get()?.data).toEqual({ prompt_builder: { test: { verification: 'queue' } } });
    const p = mdb.repos.projects.get(shop.id)!;
    expect(p.config_overrides).toEqual({});
    expect(mdb.repos.prompts.getByName(shop.id, 'rules.test')).toMatchObject({
      body: 'Test rule.',
      version: 1,
      agent_editable: false,
    });
    expect(rulesMigrationNeeded(mdb)).toBe(false);

    // Same text as the additional instructions gave (the block order and headings are kept).
    const dev = effectiveHarness(mdb.repos, p, 'dev').text;
    expect(dev).toBe(
      before('dev', [
        ['global', 'Global rule.'],
        ['project', 'Project rule.'],
      ]),
    );
    const merge = effectiveHarness(mdb.repos, p, 'merge').text;
    expect(merge).toBe(
      before('merge', [
        ['global', 'Global rule.'],
        ['project', 'Project rule.'],
        ['merge runs', 'Merge rule.'],
      ]),
    );
    expect(effectiveHarness(mdb.repos, p, 'test').text).toContain(
      '## Additional instructions (project)\nProject rule.\n\n## Additional instructions (test runs)\nTest rule.\n',
    );
    expect(effectiveHarness(mdb.repos, mdb.repos.projects.get(plain.id)!, 'dev').text).toBe(
      before('dev', [['global', 'Global rule.']]),
    );

    // One notice names where each text went.
    const notice = mdb.repos.inbox.get(report.notice_id!)!;
    expect(notice.title).toBe('Run instructions moved to the Rules page (2 layers)');
    expect(notice.context).toContain('- project Shop: `prompt_builder.extra` → `rules`');

    // A rerun changes nothing and files no notice.
    expect(migrateRules(mdb)).toEqual({ moved: [], notice_id: null });
    expect(mdb.repos.prompts.getByName(null, 'rules')?.version).toBe(1);
  });

  it('research and design runs read the dev rules; both layers of a mode are labelled', () => {
    const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.prompts.put({ project_id: null, name: 'rules.dev', body: 'Global dev.', author: 'owner' } as never);
    expect(effectiveHarness(mdb.repos, shop, 'research').text).toContain(
      '## Additional instructions (dev runs)\nGlobal dev.',
    );
    mdb.repos.prompts.put({ project_id: shop.id, name: 'rules.dev', body: 'Shop dev.', author: 'owner' } as never);
    const text = effectiveHarness(mdb.repos, shop, 'design').text;
    expect(text).toContain(
      '## Additional instructions (dev runs, global)\nGlobal dev.\n\n## Additional instructions (dev runs, project)\nShop dev.',
    );
    // An emptied rule (a cleared version) adds no block.
    mdb.repos.prompts.put({ project_id: shop.id, name: 'rules.dev', body: '', author: 'owner' } as never);
    expect(effectiveHarness(mdb.repos, shop, 'dev').text).toContain(
      '## Additional instructions (dev runs)\nGlobal dev.',
    );
    expect(effectiveHarness(mdb.repos, shop, 'test').text).not.toContain('Global dev.');
  });

  it('rules are at most 8000 characters; other prompts keep their limit', () => {
    const prompts = new PromptService({ db: mdb });
    const owner = { kind: 'owner', actor: 'owner' } as never;
    expect(() => prompts.put(null, 'rules.merge', { body: 'x'.repeat(8001) }, owner)).toThrow(/at most 8000/);
    expect(prompts.put(null, 'rules.merge', { body: 'x'.repeat(8000) }, owner).version).toBe(1);
    expect(prompts.put(null, 'rules-notes', { body: 'x'.repeat(8001) }, owner).version).toBe(1);
  });
});
