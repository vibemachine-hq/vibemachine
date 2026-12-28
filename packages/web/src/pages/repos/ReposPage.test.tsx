// Repos tab (task 339): repo cards with roles, branches, credential and mirrors; the deploy key card.
import { boardData, boardKey } from '../board/boardData.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Repo } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { ADDABLE_ROLES, gitAccountKey, savedWarningTitle } from './ReposPage.js';
import { gitLinksKey } from './Reviews.js';
import { GIT_PROVIDER_KEY, GIT_PROVIDERS_KEY } from '../../ui/git.js';
import { ME_KEY } from '../../auth/AuthGate.js';
import { projectRolesKey } from '../integrations/model.js';
import { projectConfigKey } from '../settings/projectConfig.js';
import { reposKey } from './queryKeys.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const P = '01JPROJ0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const base = {
  project_id: P,
  version: 1,
  push_allow: [],
  push_deny: [],
  agent_branch_pattern: 'vibem/*',
  integration: 'direct',
  issue_sync: false,
};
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

function render(path: string, setup?: (c: QueryClient) => void) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(reposKey(P), repos);
  setup?.(c);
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

  it('the note after a save names a dropped credential, else the remote that is not ready (VM-1380)', () => {
    const w = (code: 'remote_empty' | 'branch_missing' | 'credential_dropped' | 'links_dropped') => ({
      code,
      message: code,
    });
    expect(savedWarningTitle({ name: 'api', warnings: [w('credential_dropped')] })).toBe(
      'api is saved; its credential was removed',
    );
    expect(savedWarningTitle({ name: 'api', warnings: [w('credential_dropped'), w('remote_empty')] })).toBe(
      'api is saved; its remote is not ready yet',
    );
    expect(savedWarningTitle({ name: 'api', warnings: [w('branch_missing')] })).toBe(
      'api is saved; its remote is not ready yet',
    );
    expect(savedWarningTitle({ name: 'api', warnings: [w('links_dropped')] })).toBe(
      'api is saved; its old pull request and issue links were removed',
    );
    expect(savedWarningTitle({ name: 'api', warnings: [w('credential_dropped'), w('links_dropped')] })).toBe(
      'api is saved; its credential and old pull request and issue links were removed',
    );
  });

  it('cards with role, remote, branches, credential, read-only and mirrors', () => {
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api');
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
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api');
    expect(html).toContain('Edit workspace');
    expect(html).not.toContain('Remove workspace');
    expect(html).toContain('Remove theme');
    expect(html).toContain('Remove api');
  });
});

describe('Settings › Repos & Git (VM-1446)', () => {
  it('one row per repo, closed: remote, branches and path, integration and mirror count; details on demand', () => {
    const html = render('/projects/shop/settings?section=repos');
    expect(html).toContain('>Repos &amp; Git<');
    expect(html).toContain('aria-label="Repositories"');
    expect(html).toContain('>main → develop</span>');
    // The path has its own line and breaks only at its slashes (VM-3013).
    expect(html).toMatch(/title="repos\/api">path <span[^>]*>repos\/<\/span><span[^>]*>api<\/span>/);
    expect(html).toContain('direct · 1 mirror');
    expect(html).toContain('aria-label="Details of workspace"');
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-label="Details of api"/);
    // Closed rows hold no run branches, integration or mirror controls.
    expect(html).not.toContain('Mirrors of workspace');
    expect(html).not.toContain('repo-integration');
    // ?repo= opens one.
    const one = render('/projects/shop/settings?section=repos&repo=api', (c) =>
      c.setQueryData(ME_KEY, { scope: 'owner' }),
    );
    expect(one).toContain('Mirrors of api');
    expect(one).toContain('>Run branches<');
    expect(one).not.toContain('Mirrors of workspace');
  });

  it('a row says only what is new: one branch when both are equal, no path equal to the name, generic when open (VM-2793)', () => {
    const own = {
      ...repos[2]!,
      name: 'web',
      path: 'web',
      merge_to: 'main',
      remote: 'https://git.example.com/a/web.git',
    };
    const page = (query = '') =>
      render(`/projects/shop/settings?section=repos${query}`, (c) => c.setQueryData(reposKey(P), [own]));
    const closed = page();
    expect(closed).toContain('>main</span>');
    expect(closed).not.toContain('main → main');
    expect(closed).not.toContain('path web');
    expect(closed).not.toContain('>generic<');
    const opened = page('&repo=web');
    expect(opened).toContain('>generic<');
    expect(opened).toContain('Generic remote:');
    expect(render('/projects/shop/settings?section=repos')).toMatch(
      />main<\/span><span[^>]*title="repos\/theme">path /,
    );
  });

  it('the commit identity sits under the repos; the old Git section opens here', () => {
    const doc = (c: QueryClient) =>
      c.setQueryData(projectConfigKey(P), { layer: 'project', data: {}, version: 1, effective: {}, explain: [] });
    expect(render('/projects/shop/settings?section=repos', doc)).toContain('Commit identity');
    const old = render('/projects/shop/settings?section=git', doc);
    expect(old).toContain('aria-label="Repositories"');
    expect(old).toContain('Commit identity');
  });
});

describe('mirrors (VM-870)', () => {
  const as = (scope: string, gates: string[]) => (c: QueryClient) => {
    c.setQueryData(ME_KEY, { scope });
    c.setQueryData(projectConfigKey(P), { layer: 'project', data: {}, version: 1, effective: { gates } });
  };
  it('the owner gets add, push now, edit, remove, the auto switch and the push_public note', () => {
    const html = render(
      '/projects/shop/settings?section=repos&repo=workspace,theme,api',
      as('owner', ['deploy', 'push_public']),
    );
    expect(html).toContain('aria-label="Add a mirror to theme"');
    expect(html).toContain('aria-label="Push now to gh"');
    expect(html).toContain('aria-label="Edit mirror gh"');
    expect(html).toContain('aria-label="Remove mirror gh"');
    expect(html).toMatch(/role="switch" aria-checked="true" aria-label="Auto push to gh"/);
    expect(html).toContain('auto pushes to public mirrors still ask for your approval');
    expect(html).toContain('href="/projects/shop/settings?setting=gates"');
    expect(html).toContain('never pushed');
    expect(html).toContain('not scanned yet');
  });
  it('without the push_public gate there is no note', () => {
    expect(
      render('/projects/shop/settings?section=repos&repo=workspace,theme,api', as('owner', ['deploy'])),
    ).not.toContain('mirror-gate-note');
  });
  it('everybody else sees mirrors read-only', () => {
    const html = render(
      '/projects/shop/settings?section=repos&repo=workspace,theme,api',
      as('controller:shop', ['push_public']),
    );
    expect(html).toContain('https://github.com/me/shop.git');
    expect(html).toContain('>auto</span>');
    expect(html).not.toContain('Push now to gh');
    expect(html).not.toContain('Edit mirror gh');
    expect(html).not.toContain('Add a mirror');
    expect(html).not.toContain('Auto push to gh');
  });
});

describe('pull requests and issue sync (VM-775)', () => {
  const caps = { repos: true, scoped_tokens: true, branch_protection: true, merge: true, push_events: true };
  const gitea = (pullRequests: boolean) => ({
    kind: 'gitea',
    ok: true,
    url: 'https://gitea.example.com',
    owner: 'vibem',
    version: '1.24',
    error: null,
    capabilities: { ...caps, pull_requests: pullRequests },
    poll_minutes: 5,
  });
  const code = {
    ...repos[2]!,
    remote: 'https://gitea.example.com/vibem/api.git',
    credential: null,
    integration: 'pull_request',
    issue_sync: true,
  } as Repo;
  const T1 = '01JTASK0000000000000000001';
  const link = {
    id: 'L1',
    version: 1,
    project_id: P,
    repo_id: 'R2',
    kind: 'pull_request',
    number: 12,
    url: 'https://gitea.example.com/vibem/api/pulls/12',
    title: 'SH-4: Checkout flow',
    state: 'open',
    run_id: '01JRUN00000000000000000001',
    task_ids: [T1],
    head: 'vibem/run-01JRUN',
    base: 'develop',
    seen: { comment: 0, review: 0 },
    created_at: '2026-12-05T10:00:00.000Z',
    updated_at: '2026-12-05T10:00:00.000Z',
  };
  const setup = (pullRequests: boolean, links: unknown[]) => (c: QueryClient) => {
    c.setQueryData(GIT_PROVIDER_KEY, gitea(pullRequests));
    c.setQueryData(GIT_PROVIDERS_KEY, []);
    c.setQueryData(reposKey(P), [repos[0], repos[1], code]);
    c.setQueryData(gitLinksKey(P), links);
    c.setQueryData(
      boardKey(P),
      boardData([{ id: T1, key: 'SH-4', title: 'Checkout flow', status: 'waiting' }] as never),
    );
  };

  it('code repos get the integration segmented control and the issue sync toggle; reference repos none', () => {
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api', setup(true, []));
    expect(html).toContain('aria-label="Integration of api"');
    expect(html).toContain('aria-label="Integration of workspace"');
    expect(html).not.toContain('aria-label="Integration of theme"');
    expect(html).toContain('Sync issues ⇄ tasks');
    expect(html).toContain('Runs open a pull request into develop');
  });

  it('an open pull request behind 100 newer entries is listed; none is claimed before all open ones are read (VM-2696)', () => {
    const newer = Array.from({ length: 100 }, (_, n) => ({
      ...link,
      id: `merged-${n}`,
      number: 200 + n,
      state: 'merged',
    }));
    const page = (open?: unknown[]) =>
      render('/projects/shop/settings?section=repos', (c) => {
        setup(true, newer)(c);
        if (open) c.setQueryData([...gitLinksKey(P), 'open'], open);
      });
    const html = page([{ ...link, title: 'Waits for a merge', state: 'open' }]);
    expect(html).toContain('Open pull requests · 1');
    expect(html).toContain('Waits for a merge');
    expect(page()).not.toContain('No open pull request');
    expect(page([])).toContain('No open pull request');
  });

  it('with an issue tracker only the pull request switch is blocked (VM-2319)', () => {
    const sync = (tracker: object | null) => {
      const html = render('/projects/shop/settings?section=repos&repo=api', (c) => {
        setup(false, [])(c);
        c.setQueryData(reposKey(P), [{ ...code, integration: 'direct', issue_sync: false }]);
        c.setQueryData(projectRolesKey(P), { project_id: P, roles: [], issue_tracker: tracker });
      });
      const at = html.slice(html.indexOf('data-testid="repo-integration"'));
      return { box: /<input type="checkbox"[^>]*>/.exec(at)![0], html: at };
    };
    expect(sync(null).box).toContain('disabled');
    const jira = sync({ id: 'I1', name: 'jira', provider: 'jira' });
    expect(jira.box).not.toContain('disabled');
    expect(jira.html).toContain('Issues come from jira.');
    expect(jira.html).toContain('has no pull requests');
  });

  it('an owner on a Gitea project gets Install webhooks (VM-2195); others do not', () => {
    const asOwner = render('/projects/shop/settings?section=repos', (c) => {
      setup(true, [])(c);
      c.setQueryData(ME_KEY, { scope: 'owner' });
    });
    expect(asOwner).toContain('aria-label="Webhooks"');
    expect(asOwner).toContain('Install webhooks');
    const asController = render('/projects/shop/settings?section=repos', (c) => {
      setup(true, [])(c);
      c.setQueryData(ME_KEY, { scope: 'controller' });
    });
    expect(asController).not.toContain('Install webhooks');
  });

  it('without pull requests on the provider the controls say why (a repo already set keeps its way back)', () => {
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api', setup(false, []));
    expect(html).toContain('The git provider (gitea) has no pull requests.');
  });

  it('the review card lists open pull requests with tasks, run and provider link, and Sync now', () => {
    const html = render(
      '/projects/shop/settings?section=repos&repo=workspace,theme,api',
      setup(true, [link, { ...link, id: 'L2', number: 9, state: 'merged' }]),
    );
    expect(html).toContain('Pull requests and issues');
    expect(html).toContain('Sync now');
    expect(html).toContain('Open pull requests · 1');
    expect(html).toContain('href="https://gitea.example.com/vibem/api/pulls/12"');
    expect(html).toContain('SH-4: Checkout flow');
    expect(html).toContain('vibem/run-01JRUN → develop');
    expect(html).toContain('/projects/shop/board?task=SH-4');
    expect(html).toContain('/projects/shop/runs/01JRUN00000000000000000001');
    expect(html).toContain('Merged and closed pull requests · 1');
  });

  it('no review card while no repo uses pull requests or issue sync and nothing was linked', () => {
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api');
    expect(html).not.toContain('Pull requests and issues');
  });
});

describe('machine account line (task VM-795)', () => {
  const account = {
    project_id: P,
    mode: 'machine',
    provider: 'gitea',
    kind: 'gitea',
    user: 'vibem-shop',
    exists: true,
    created_at: '2026-12-01T10:00:00Z',
    tokens: null,
    live_runs: 2,
    error: null,
  };
  const withAccount = (a: Record<string, unknown>) => (c: QueryClient) =>
    c.setQueryData(gitAccountKey(P), { ...account, ...a });

  it('machine mode: account, live run tokens and Re-issue', () => {
    const html = render('/projects/shop/settings?section=repos&repo=workspace,theme,api', withAccount({}));
    expect(html).toContain('aria-label="Machine account"');
    expect(html).toContain('vibem-shop');
    expect(html).toContain('tokens of 2 live runs');
    expect(html).toContain('Re-issue tokens…');
  });

  it('an account not created yet offers no re-issue; idle and failing states', () => {
    const fresh = render(
      '/projects/shop/settings?section=repos&repo=workspace,theme,api',
      withAccount({ exists: false, live_runs: 0 }),
    );
    expect(fresh).toContain('not created yet');
    expect(fresh).not.toContain('Re-issue tokens');
    expect(
      render(
        '/projects/shop/settings?section=repos&repo=workspace,theme,api',
        withAccount({ live_runs: 0, tokens: 0 }),
      ),
    ).toContain('no live tokens');
    expect(
      render(
        '/projects/shop/settings?section=repos&repo=workspace,theme,api',
        withAccount({ error: 'gitea is down', exists: null }),
      ),
    ).toContain('>gitea is down</span>');
  });

  it('regular mode explains there is no machine account; no provider shows nothing', () => {
    const regular = render(
      '/projects/shop/settings?section=repos&repo=workspace,theme,api',
      withAccount({ mode: 'regular', user: null, exists: null }),
    );
    expect(regular).toContain('No machine account');
    expect(regular).not.toContain('Re-issue');
    expect(
      render('/projects/shop/settings?section=repos&repo=workspace,theme,api', withAccount({ mode: 'none' })),
    ).not.toContain('Machine account');
  });
});
