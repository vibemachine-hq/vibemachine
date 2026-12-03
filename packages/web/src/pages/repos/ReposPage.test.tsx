// Repos tab (task 339): repo cards with roles, branches, credential and mirrors; the deploy key card.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Repo } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { ADDABLE_ROLES, reposKey } from './ReposPage.js';

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const base = { project_id: P, version: 1, push_allow: [], push_deny: [], agent_branch_pattern: 'vibem/*' };
const repos = [
  {
    ...base,
    id: 'R0',
    name: 'workspace',
    role: 'workspace',
    remote: 'http://pi:3100/git/shop-workspace.git',
    path: '.',
    default_branch: 'main',
    merge_to: 'main',
    readonly: false,
    credential: null,
    mirrors: [{ name: 'gh', url: 'https://github.com/me/shop.git', credential: 'GH', auto: true }],
  },
  {
    ...base,
    id: 'R1',
    name: 'theme',
    role: 'reference',
    remote: 'git@github.com:me/theme.git',
    path: 'repos/theme',
    default_branch: 'main',
    merge_to: 'main',
    readonly: true,
    credential: null,
    mirrors: [],
  },
  {
    ...base,
    id: 'R2',
    name: 'api',
    role: 'code',
    remote: 'https://gitlab.com/me/api.git',
    path: 'repos/api',
    default_branch: 'main',
    merge_to: 'develop',
    readonly: false,
    credential: 'GL_TOKEN',
    mirrors: [],
  },
] as unknown as Repo[];

function render(path: string) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(reposKey(P), repos);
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

describe('repos tab (task 339)', () => {
  it('the Add dialog never offers the workspace role (one per project, task 346)', () => {
    expect(ADDABLE_ROLES).toEqual(['code', 'reference']);
  });

  it('cards with role, remote, branches, credential, read-only and mirrors', () => {
    const html = render('/projects/shop/repos');
    expect(html).not.toContain('coming in');
    expect(html).toContain('>workspace</span>');
    expect(html).toContain('>reference</span>');
    expect(html).toContain('read-only');
    expect(html).toContain('main → develop');
    expect(html).toContain('GL_TOKEN');
    expect(html).toContain('https://github.com/me/shop.git');
    expect(html).toContain('>auto</span>');
    expect(html).toContain('Add repo');
    expect(html).toContain('SSH deploy key');
  });

  it('no Remove on the workspace repo: the master refuses it (VM-411)', () => {
    const html = render('/projects/shop/repos');
    expect(html).toContain('Edit workspace');
    expect(html).not.toContain('Remove workspace');
    expect(html).toContain('Remove theme');
    expect(html).toContain('Remove api');
  });
});
