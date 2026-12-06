// Settings search (task 549): ranking over labels, keys, descriptions and values; sections; platform/project links.
import { describe, expect, it } from 'vitest';
import { settingJumps } from '../shell/CommandPalette.js';
import { platformHref, projectHref, searchSettings } from './settingsSearch.js';

describe('searchSettings', () => {
  it("'test' finds the test cadence keys, label matches first", () => {
    const hits = searchSettings('test');
    const ids = hits.map((h) => h.id);
    expect(ids).toContain('alternation.test_review_threshold');
    expect(ids.indexOf('alternation.test_review_threshold')).toBeLessThan(10);
    const firstDescOnly = hits.findIndex((h) => !h.label.toLowerCase().includes('test'));
    const lastLabel = hits.map((h) => h.label.toLowerCase().includes('test')).lastIndexOf(true);
    if (firstDescOnly >= 0) expect(firstDescOnly).toBeGreaterThan(lastLabel);
  });

  it('matches keys, descriptions, values and sections; marks Advanced keys', () => {
    expect(searchSettings('stall.cooldown').map((h) => h.id)).toContain('stall.cooldown_minutes');
    expect(searchSettings('stall.cooldown')[0]).toMatchObject({ advanced: true, where: 'Testing and merging cadence' });
    expect(searchSettings('burning limits').map((h) => h.id)).toContain('stall.limit'); // description
    expect(searchSettings('claude-opus-5-5').map((h) => h.id)).toContain('modes.dev.model'); // value
    const tg = searchSettings('telegram');
    expect(tg.some((h) => h.kind === 'section' && h.id === 'notifications')).toBe(true);
    expect(searchSettings('x')).toEqual([]);
    expect(searchSettings('zzzz-nothing')).toEqual([]);
  });

  it('links: platform and project jumps; dedicated keys go to their section; platform-only sections', () => {
    const key = { kind: 'setting' as const, id: 'alternation.test_review_threshold' };
    expect(platformHref(key)).toBe('/settings?setting=alternation.test_review_threshold');
    expect(projectHref(key, 'shop')).toBe('/projects/shop/settings?setting=alternation.test_review_threshold');
    expect(platformHref({ kind: 'setting', id: 'mcp.dev' })).toBe('/integrations/mcp');
    expect(projectHref({ kind: 'setting', id: 'prompt_builder.dev.max_tasks' }, 'shop')).toBe(
      '/projects/shop/settings?section=prompts',
    );
    expect(platformHref({ kind: 'section', id: 'git' })).toBe('/integrations/git');
    expect(projectHref({ kind: 'section', id: 'git' }, 'shop')).toBeNull();
    expect(projectHref({ kind: 'section', id: 'secrets' }, 'shop')).toBe('/projects/shop/settings?section=secrets');
  });
});

describe('palette setting jumps', () => {
  it('a few setting targets, to the project when inside one', () => {
    const outside = settingJumps('review threshold', null);
    expect(outside[0]).toMatchObject({ kind: 'setting', hint: 'setting' });
    expect(outside[0]!.href).toMatch(/^\/settings\?setting=alternation\.test_review_threshold$/);
    const inside = settingJumps('review threshold', 'shop');
    expect(inside[0]!.href).toBe('/projects/shop/settings?setting=alternation.test_review_threshold');
    expect(inside[0]!.hint).toBe('shop setting');
    expect(settingJumps('test', null).length).toBeLessThanOrEqual(4);
    expect(settingJumps('t', null)).toEqual([]);
  });
});
