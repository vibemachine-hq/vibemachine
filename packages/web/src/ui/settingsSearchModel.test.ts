// Settings search (task 549): ranking over labels, keys, descriptions and values; sections; platform/project links.
import { describe, expect, it } from 'vitest';
import { SETTINGS_NAV } from '../pages/settings/GlobalSettings.js';
import { NAV } from '../pages/settings/ProjectSettings.js';
import { settingJumps } from '../shell/CommandPalette.js';
import {
  platformHref,
  platformOnlyKey,
  platformSearchHref,
  projectHref,
  searchSettings,
} from './settingsSearchModel.js';

describe('simple mode (VM-3035)', () => {
  const simple = (q: string) => searchSettings(q, undefined, Infinity, { mode: 'simple' });

  it('names and explains the results in the words of the page', () => {
    const cycle = simple('work cycle').find((h) => h.id === 'workflow.mode');
    expect(cycle?.description).toContain('Build, Merge in and Check take turns');
    expect(simple('longest build phase')[0]).toMatchObject({ id: 'cycle.max_hours', label: 'Longest Build phase' });
    expect(
      simple('offline')
        .map((h) => h.description)
        .join(' '),
    ).not.toMatch(/\bnodes?\b/i);
    expect(settingJumps('longest build', null, 'simple')[0]?.label).toBe('Longest Build phase');
  });

  it("still finds a setting by the catalog's words; expert mode keeps them", () => {
    expect(simple('longest dev phase').map((h) => h.id)).toContain('cycle.max_hours');
    expect(searchSettings('longest dev phase', undefined, 20, { mode: 'expert' })).toEqual(
      searchSettings('longest dev phase'),
    );
    expect(settingJumps('longest dev phase', null)[0]?.label).toBe('Longest dev phase');
  });
});

describe('searchSettings', () => {
  it("'cycle' finds the test cadence keys, label matches first", () => {
    const hits = searchSettings('cycle');
    const ids = hits.map((h) => h.id);
    expect(ids).toContain('cycle.max_hours');
    expect(ids.indexOf('cycle.max_hours')).toBeLessThan(10);
    const firstDescOnly = hits.findIndex((h) => !h.label.toLowerCase().includes('cycle'));
    const lastLabel = hits.map((h) => h.label.toLowerCase().includes('cycle')).lastIndexOf(true);
    if (firstDescOnly >= 0) expect(firstDescOnly).toBeGreaterThan(lastLabel);
  });

  it("the label 'Longest dev phase' finds cycle.max_hours first (e2e settings search, VM-1877)", () => {
    expect(searchSettings('longest dev phase')[0]).toMatchObject({ id: 'cycle.max_hours', where: 'Work cycle' });
  });

  it('matches keys, descriptions, values and sections; marks Advanced keys', () => {
    expect(searchSettings('stall.cooldown').map((h) => h.id)).toContain('stall.cooldown_minutes');
    expect(searchSettings('stall.cooldown')[0]).toMatchObject({ advanced: true, where: 'Work cycle' });
    expect(searchSettings('burning limits').map((h) => h.id)).toContain('stall.limit'); // description
    expect(searchSettings('claude-opus-5-6').map((h) => h.id)).toContain('models.dev.claude.model'); // value
    const tg = searchSettings('telegram');
    expect(tg.some((h) => h.kind === 'section' && h.id === 'notifications')).toBe(true);
    expect(searchSettings('x')).toEqual([]);
    expect(searchSettings('zzzz-nothing')).toEqual([]);
  });

  it('links: platform and project jumps; dedicated keys go to their section; platform-only sections', () => {
    const key = { kind: 'setting' as const, id: 'cycle.max_hours' };
    expect(platformHref(key)).toBe('/settings?setting=cycle.max_hours');
    expect(projectHref(key, 'shop')).toBe('/projects/shop/settings?setting=cycle.max_hours');
    expect(platformHref({ kind: 'setting', id: 'mcp.dev' })).toBe('/integrations/mcp');
    // VM-1757: roles and issue intake are edited on the Integrations page and the project's Integrations section.
    expect(platformHref({ kind: 'setting', id: 'integrations.roles.registry' })).toBe('/integrations/registry');
    expect(platformHref({ kind: 'setting', id: 'integrations.roles.notify' })).toBe('/integrations/notifications');
    expect(platformHref({ kind: 'setting', id: 'integrations.issue_intake.rules' })).toBe(
      '/integrations/trackers#issue-intake',
    );
    expect(projectHref({ kind: 'setting', id: 'integrations.issue_intake.rules' }, 'shop')).toBe(
      '/projects/shop/settings?section=integrations',
    );
    expect(projectHref({ kind: 'setting', id: 'prompt_builder.dev.max_tasks' }, 'shop')).toBe(
      '/projects/shop/settings?section=prompts',
    );
    expect(platformHref({ kind: 'section', id: 'git' })).toBe('/integrations/git');
    expect(projectHref({ kind: 'section', id: 'git' }, 'shop')).toBeNull();
    expect(projectHref({ kind: 'section', id: 'secrets' }, 'shop')).toBe('/projects/shop/settings?section=secrets');
  });
});

describe('every setting and section is found where it is edited (VM-2595)', () => {
  it('each section of both navigations comes up by its name, with its address', () => {
    for (const n of SETTINGS_NAV) {
      const hit = searchSettings(n.label).find((h) => h.kind === 'section' && h.label === n.label);
      expect(hit, n.label).toBeDefined();
      expect(platformHref(hit!)).toBe(n.key === 'general' ? '/settings' : `/settings/${n.key}`);
    }
    for (const n of NAV) {
      const hrefs = searchSettings(n.label, undefined, 20, { project: true })
        .filter((h) => h.kind === 'section')
        .map((h) => projectHref(h, 'shop'));
      expect(hrefs, n.label).toContain(`/projects/shop/settings?section=${n.key}`);
    }
    // A project's own sections stay out of the platform's search.
    expect(searchSettings('danger zone').map((h) => h.id)).not.toContain('project-danger');
    expect(searchSettings('backup').some((h) => h.id === 'updates')).toBe(true);
  });

  it('permissions, tool records and approval flags open their own section', () => {
    const at = (id: string) => platformHref({ kind: 'setting', id });
    expect(at('permissions.dev')).toBe('/settings/permissions?role=dev');
    expect(at('permissions_until.merge')).toBe('/settings/permissions?role=merge');
    for (const k of ['policy', 'pins', 'custom', 'skip', 'exclude']) expect(at(`tools.${k}`)).toBe('/settings/tools');
    expect(at('tools.project')).toBe('/settings?setting=tools.project');
    expect(at('notifications.approvals.telegram')).toBe(
      '/settings/notifications?setting=notifications.approvals.telegram',
    );
    expect(at('notifications.routes.run_failed')).toBe(
      '/settings/notifications?setting=notifications.routes.run_failed',
    );
    expect(projectHref({ kind: 'setting', id: 'permissions.dev' }, 'shop')).toBe(
      '/projects/shop/settings?section=permissions&role=dev',
    );
    // A key of the whole master is not set in a project: the palette goes to the platform page.
    expect(projectHref({ kind: 'setting', id: 'tools.policy' }, 'shop')).toBeNull();
  });
});

describe('project settings search (VM-1020)', () => {
  it('finds only what a project can set: no platform-only sections or keys, only listed keys', () => {
    const platform = searchSettings('telegram');
    expect(platform.some((h) => h.kind === 'section' && h.id === 'notifications')).toBe(true);
    const project = searchSettings('telegram', undefined, 20, { project: true });
    expect(project.some((h) => h.kind === 'section')).toBe(false);
    expect(searchSettings('secrets', undefined, 20, { project: true }).map((h) => h.id)).toContain('secrets');
    expect(searchSettings('danger mode').map((h) => h.id)).toContain('controllers.danger_mode');
    expect(searchSettings('danger mode', undefined, 50, { project: true }).map((h) => h.id)).not.toContain(
      'controllers.danger_mode',
    );
    expect(platformOnlyKey('controllers.danger_mode_until')).toBe(true);
    expect(platformOnlyKey('db_health.wal_mb')).toBe(true);
    expect(platformOnlyKey('context.repo_map_tokens')).toBe(false);
    const listed = searchSettings('longest dev phase', undefined, 20, {
      project: true,
      listed: (p) => p !== 'cycle.max_hours',
    });
    expect(listed.map((h) => h.id)).not.toContain('cycle.max_hours');
    expect(platformSearchHref(' tele gram ')).toBe('/settings?q=tele%20gram');
  });
});

describe('palette setting jumps', () => {
  it('a few setting targets, to the project when inside one', () => {
    const outside = settingJumps('longest dev phase', null);
    expect(outside[0]).toMatchObject({ kind: 'setting', hint: 'setting' });
    expect(outside[0]!.href).toMatch(/^\/settings\?setting=cycle\.max_hours$/);
    const inside = settingJumps('longest dev phase', 'shop');
    expect(inside[0]!.href).toBe('/projects/shop/settings?setting=cycle.max_hours');
    expect(inside[0]!.hint).toBe('shop setting');
    expect(settingJumps('test', null).length).toBeLessThanOrEqual(4);
    expect(settingJumps('t', null)).toEqual([]);
  });
});
