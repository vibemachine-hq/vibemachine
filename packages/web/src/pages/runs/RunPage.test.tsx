// Minimal run view (task 65): `/projects/:slug/runs/:id` shows the run header and the transcript section.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { runKey } from './RunPage.js';

const P = '01JPROJ0000000000000000001';
const R = '01JRUN00000000000000ABCDEF';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const run = {
  id: R,
  project_id: P,
  mode: 'dev',
  status: 'running',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  reason: null,
  created_at: new Date().toISOString(),
  started_at: new Date().toISOString(),
  ended_at: null,
  usage: { input: 48_000, output: 9_600, cache_read: 0, cache_write: 0, cost_usd: 0.96 },
  commits: [],
  takeover: false,
} as unknown as Run;

function render(path: string) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(runKey(R), run);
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

describe('run view (task 65)', () => {
  it('renders the run header and its transcript under the Runs tab', () => {
    const html = render(`/projects/shop/runs/${R}`);
    expect(html).toContain('run 00abcdef');
    expect(html).toContain('claude · claude-opus-5-5 · medium');
    expect(html).toContain('48k in · 9.6k out');
    expect(html).toContain('$0.96');
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain('Loading the transcript');
  });

  it('the Runs tab without a run id keeps its placeholder', () => {
    expect(render('/projects/shop/runs')).toContain('coming with task 66');
  });
});
