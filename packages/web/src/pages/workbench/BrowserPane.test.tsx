// Workbench › Browser (task 166): empty state and the frame chrome of an open session (server-rendered).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BrowserSession, Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { BrowserPane, browsersKey } from './BrowserPane.js';

const project = { id: '01PROJ', slug: 'shop', name: 'Shop' } as Project;
const session = {
  id: '01BRSESSION000000000000001',
  project_id: project.id,
  node_id: '01NODE',
  node_name: 'pi5-master',
  persistent: false,
  memory_mb: 1024,
  idle_minutes: 30,
  started_at: '2026-11-27T18:00:00Z',
  last_used_at: '2026-11-27T18:00:00Z',
  browser: 'HeadlessChrome/146.0.7680.0',
  cdp_path: '/api/v1/browsers/01BRSESSION000000000000001/cdp',
} as BrowserSession;

function render(sessions: BrowserSession[], runs: Run[] = []) {
  const c = new QueryClient();
  c.setQueryData(browsersKey(project.id), sessions);
  c.setQueryData(['runs', 'live', project.id], runs);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/projects/shop/workbench/browser">
        <BrowserPane project={project} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('BrowserPane', () => {
  it('without a session: explains and offers Open browser', () => {
    const html = render([]);
    expect(html).toContain('No browser open');
    expect(html).toContain('Open browser');
  });

  it('a session: one bar with the node, Take control and Screenshot, the rest behind icons (VM-2809)', () => {
    const html = render([session], [{ id: '01RUN00000000000000000ABCDEF', mode: 'dev', status: 'running' } as Run]);
    expect(html).toMatch(/<a [^>]*href="\/nodes\/01NODE"[^>]*>pi5-master<\/a>/);
    // The technical facts and the rare actions wait behind their buttons.
    expect(html).toContain('aria-label="About this browser"');
    expect(html).toContain('aria-label="Browser actions"');
    expect(html).not.toMatch(/chromium|1024 MB|CDP screencast|Close browser|Another browser/);
    expect(html).toContain('Agent activity');
    expect(html).toContain('dev run 00abcdef may use this browser');
    expect(html).toContain('Take control');
    expect(html).toMatch(/<input aria-label="URL"[^>]*spellCheck="false"/);
    expect(html).toContain('Screenshot');
    expect(html).toContain('aria-label="Live view of the remote browser"');
    expect(html).toContain('aria-label="Full screen"');
  });
});
