// Project · Settings (task 70): sub-nav, config table with provenance, explain hint, danger zone.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { projectConfigKey } from './ProjectSettings.js';

const P = '01JPROJ0000000000000000001';
const project = {
  id: P,
  slug: 'shop',
  name: 'Shop',
  key_prefix: 'SH',
  description: '',
  status: 'active',
  version: 1,
  created_at: new Date().toISOString(),
} as unknown as Project;
const doc = {
  layer: 'project',
  project_id: P,
  data: { modes: { dev: { model: 'claude-sonnet-5-5' } } },
  version: 3,
  updated_at: new Date().toISOString(),
  effective: { controllers: { allow_approvals: false, allow_approvals_until: null } },
  explain: [
    {
      path: 'modes.dev.model',
      value: 'claude-sonnet-5-5',
      source: 'project',
      overridden: [{ source: 'default', value: 'claude-opus-5-5' }],
    },
    { path: 'modes.dev.effort', value: 'medium', source: 'default', overridden: [] },
    { path: 'budget.daily_usd', value: 5, source: 'global', overridden: [{ source: 'default', value: null }] },
    { path: 'controllers.allow_approvals', value: false, source: 'default', overridden: [] },
  ],
} as unknown as ConfigDocument;

function render(path: string) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(projectConfigKey(P), doc);
  c.setQueryData(['config', 'danger'], { active: [], warning: 'Dangerous: be careful.' });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('project settings (task 70)', () => {
  it('General: project facts, the override list and the sub-nav with override counts', () => {
    const html = render('/projects/shop/settings');
    expect(html).not.toContain('coming with task 70');
    expect(html).toContain('aria-label="Settings sections"');
    expect(html).toContain('Modes &amp; models');
    expect(html).toContain('Danger zone');
    expect(html).toContain('SH');
    expect(html).toContain('modes.dev.model');
    expect(html).toContain('title="Project overrides">1</span>');
  });

  it('a config section: effective value, provenance, struck-through lower value, Override/Reset', () => {
    const html = render('/projects/shop/settings?section=models');
    expect(html).toContain('modes.dev.model');
    expect(html).toContain('claude-sonnet-5-5');
    expect(html).toMatch(/line-through[^"]*">claude-opus-5-5/);
    expect(html).toContain('>project</span>');
    expect(html).toContain('>Reset</button>');
    expect(html).toContain('>Override</button>');
    expect(html).toContain('Select a key to see where its value comes from');
    expect(html).not.toContain('budget.daily_usd');
  });

  it('the danger zone: switches with the warning and archive', () => {
    const html = render('/projects/shop/settings?section=danger');
    expect(html).toContain('Controllers may approve gated actions');
    expect(html).toContain('Dangerous: be careful.');
    expect(html).toContain('Turn on…');
    expect(html).toContain('Archive…');
  });

  it('placeholders for sections built by other tasks', () => {
    expect(render('/projects/shop/settings?section=prompts')).toContain('coming with task 143');
  });
});
