// A task or run opened under another project's URL moves to its own project (VM-2092).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run, Task } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { PROJECTS_KEY, runHref } from '../ui/projects.js';
import { taskKey } from './board/model.js';
import { inOtherProject, ownProjectTarget } from './OwnProject.js';
import { projectKey, ProjectPage } from './ProjectPage.js';
import { runKey } from './runs/RunPage.js';
import { taskPageHref } from './board/taskRuns.js';
import { preloadPages } from '../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const shop = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active', kind: 'product', version: 1 } as Project;
const music = { id: 'P2', slug: 'sync-music', name: 'Sync Music', status: 'active', kind: 'product', version: 1 };
const ctrl = { id: 'P0', slug: 'controller', name: 'Controller', internal: true };
const projects = new Map([
  ['P1', shop],
  ['P2', music],
  ['P0', ctrl],
] as [string, Pick<Project, 'id' | 'slug' | 'name' | 'internal'>][]);

describe('ownProjectTarget', () => {
  it("names the item's own project page, search and hash kept", () => {
    expect(
      ownProjectTarget(projects, 'P2', (p) => taskPageHref(p, 'SM-1'), { search: '?x=1', hash: '#notes' }),
    ).toEqual({ href: '/projects/sync-music/tasks/SM-1?x=1#notes', loading: false });
    expect(ownProjectTarget(projects, 'P2', (p) => runHref(p, 'R1'), { search: '', hash: '' }).href).toBe(
      '/projects/sync-music/runs/R1',
    );
    // A Controller run opens on the Controller page.
    expect(ownProjectTarget(projects, 'P0', (p) => runHref(p, 'R1'), { search: '', hash: '' }).href).toBe(
      '/controller',
    );
  });

  it('loads while no project list is known; an unknown project has no target', () => {
    expect(ownProjectTarget(new Map(), 'P2', (p) => runHref(p, 'R1'), { search: '', hash: '' })).toEqual({
      href: null,
      loading: true,
    });
    expect(ownProjectTarget(projects, 'P9', (p) => runHref(p, 'R1'), { search: '', hash: '' })).toEqual({
      href: null,
      loading: false,
    });
  });

  it('tells a foreign item apart', () => {
    expect(inOtherProject(shop, { project_id: 'P2' })).toBe(true);
    expect(inOtherProject(shop, { project_id: 'P1' })).toBe(false);
    expect(inOtherProject(shop, undefined)).toBe(false);
  });
});

describe("another project's task or run under Shop's URL", () => {
  const render = (path: string, seed: (c: QueryClient) => void) => {
    const c = new QueryClient();
    c.setQueryData(projectKey('shop'), shop);
    seed(c);
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={path}>
          <Routes>
            <Route path="/projects/:slug/*" element={<ProjectPage />} />
          </Routes>
        </StaticRouter>
      </QueryClientProvider>,
    );
  };
  const task = {
    id: 'T1',
    key: 'SM-1',
    project_id: 'P2',
    title: 'Sync playlists',
    status: 'ready',
    version: 1,
  } as Task;
  const run = { id: 'R1', project_id: 'P2', mode: 'dev', status: 'running', task_ids: [] } as unknown as Run;

  it('the task page does not show the task in the wrong frame; while the projects load it says Loading…', () => {
    const html = render('/projects/shop/tasks/SM-1', (c) => c.setQueryData(taskKey('SM-1'), task));
    expect(html).not.toContain('aria-label="Task page"');
    expect(html).not.toContain('Sync playlists');
    expect(html).toContain('Loading…');
  });

  it('a project the caller cannot see is named as another project, not shown under Shop', () => {
    const html = render('/projects/shop/runs/R1', (c) => {
      c.setQueryData(runKey('R1'), run);
      c.setQueryData(PROJECTS_KEY, [shop]);
    });
    expect(html).toContain('This run belongs to another project.');
  });
});
