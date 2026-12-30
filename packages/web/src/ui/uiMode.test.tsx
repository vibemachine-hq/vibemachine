// Simple / expert interface mode (VM-1779): the mode the shell shows, the entries, tabs, views and settings sections
// each mode lists, and the switch.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OwnerPreferences } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { boardViews } from '../pages/board/BoardPage.js';
import { MorePage } from '../pages/Pages.js';
import { projectTabs, visibleTabs } from '../pages/ProjectPage.js';
import { NAV, NAV_LOW, SIDEBAR_NAV, navFor } from '../shell/nav.js';
import { UiModeButton } from '../shell/Shell.js';
import { SettingsSubNav } from './ConfigEditor.js';
import { PREFERENCES_KEY } from './pins.js';
import { storedUiMode, uiModeOf } from './uiMode.js';

const prefs = (ui_mode?: OwnerPreferences['ui_mode']) =>
  ({ pinned_projects: [], version: 1, updated_at: null, ...(ui_mode ? { ui_mode } : {}) }) as OwnerPreferences;

function render(node: ReactNode, mode: OwnerPreferences['ui_mode'] | null, location = '/') {
  const client = new QueryClient();
  if (mode) client.setQueryData(PREFERENCES_KEY, prefs(mode));
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('interface mode (VM-1779)', () => {
  it('follows the master, else what this browser saw last, else expert', () => {
    expect(uiModeOf(prefs('simple'), 'expert')).toBe('simple');
    expect(uiModeOf(prefs('expert'), 'simple')).toBe('expert');
    // A master that sends no mode (an older build) shows everything.
    expect(uiModeOf(prefs(), 'simple')).toBe('expert');
    // Still loading: the last mode seen, so a reload does not flash the other one.
    expect(uiModeOf(undefined, 'simple')).toBe('simple');
    expect(uiModeOf(undefined, null)).toBe('expert');
    const data = new Map<string, string>([['vm-ui-mode', 'simple']]);
    expect(storedUiMode({ getItem: (k) => data.get(k) ?? null })).toBe('simple');
    data.set('vm-ui-mode', 'wizard');
    expect(storedUiMode({ getItem: (k) => data.get(k) ?? null })).toBeNull();
  });

  it('simple navigation keeps Needs me, Controller, Dashboard, Projects, Usage and Settings', () => {
    expect(navFor(NAV, true).map((n) => n.label)).toEqual([
      'Needs me',
      'Controller',
      'Dashboard',
      'Projects',
      'Usage',
      'Settings',
    ]);
    expect(navFor(NAV, false)).toEqual(NAV);
    expect(navFor([NAV_LOW], true)).toEqual([]);
    // The sidebar has it below Usage (VM-2740).
    const low = SIDEBAR_NAV.map((n) => n.label);
    expect(low.slice(-3)).toEqual(['Usage', NAV_LOW.label, 'Settings']);
  });

  it('simple project tabs leave out Workbench, Memory and Automation unless one is open; workshops keep theirs', () => {
    const product = projectTabs('product');
    expect(visibleTabs(product, 'product', true).map((t) => t.key)).toEqual([
      'controller',
      'board',
      'runs',
      'gallery',
      'settings',
    ]);
    expect(visibleTabs(product, 'product', true, 'memory').map((t) => t.key)).toContain('memory');
    // Builds once the project has one (VM-3140).
    expect(visibleTabs(product, 'product', true, 'board', true).map((t) => t.key)).toContain('builds');
    expect(visibleTabs(product, 'product', false)).toEqual(product);
    const workshop = projectTabs('workshop');
    expect(visibleTabs(workshop, 'workshop', true)).toEqual(workshop);
  });

  it('simple board views leave out Lanes and Milestones (VM-2199) unless it is open', () => {
    expect(boardViews(true)).toEqual(['kanban', 'list']);
    expect(boardViews(true, 'lanes')).toEqual(['kanban', 'list', 'lanes']);
    expect(boardViews(true, 'milestones')).toEqual(['kanban', 'list', 'milestones']);
    expect(boardViews(false)).toEqual(['kanban', 'list', 'lanes', 'milestones']);
  });

  it('settings sections: simple lists its keys plus the open one and drops History & undo', () => {
    const items = [
      { key: 'general', label: 'General' },
      { key: 'skills', label: 'Skills' },
      { key: 'tokens', label: 'API tokens' },
    ] as const;
    const nav = (value: (typeof items)[number]['key']) => (
      <SettingsSubNav items={items} value={value} onChange={() => undefined} history="/h" simpleKeys={['general']} />
    );
    const simple = render(nav('general'), 'simple');
    expect(simple).toContain('General');
    expect(simple).not.toContain('Skills');
    expect(simple).not.toContain('History &amp; undo');
    expect(render(nav('skills'), 'simple')).toContain('Skills');
    const expert = render(nav('general'), 'expert');
    expect(expert).toContain('Skills');
    expect(expert).toContain('API tokens');
    expect(expert).toContain('History &amp; undo');
  });

  it('phones: the section picker is the title and carries the action, search and history (VM-2779)', () => {
    const html = render(
      <SettingsSubNav
        items={[{ key: 'tokens', label: 'API tokens' }]}
        value="tokens"
        onChange={() => undefined}
        history="/h"
        phoneSelect
        phoneAction={<button type="button">Create token</button>}
        phoneSearch={{ open: false, onToggle: () => undefined }}
      />,
      'expert',
    );
    const picker = html.slice(0, html.indexOf('<nav'));
    expect(picker).toContain('aria-label="Settings section"');
    expect(picker).toContain('Create token');
    expect(picker).toMatch(/aria-label="Find a setting" aria-expanded="false"/);
    expect(picker).toContain('aria-label="History &amp; undo"');
  });

  it('the switch says the mode, and More lists the entries of the mode', () => {
    expect(render(<UiModeButton row />, 'simple')).toMatch(/role="switch" aria-checked="false"/);
    expect(render(<UiModeButton row />, 'expert')).toMatch(/role="switch" aria-checked="true"/);
    const simpleMore = render(<MorePage />, 'simple', '/more');
    expect(simpleMore).toContain('Usage');
    expect(simpleMore).not.toContain('Pipelines');
    expect(simpleMore).not.toContain('Activity · Jobs · History');
    expect(render(<MorePage />, 'expert', '/more')).toContain('Pipelines');
  });
});
