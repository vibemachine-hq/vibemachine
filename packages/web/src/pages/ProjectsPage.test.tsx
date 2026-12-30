// Projects list and project page frame (task 62).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TEXT_LIMITS, type MilestoneView, type Project, type Run } from '@vibem/shared';
import { slugify } from '@vibem/shared/light';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { ApiError } from '../lib/api.js';
import { GIT_PROVIDERS_KEY } from '../ui/git.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { FirstProjectFields, type FirstProjectForm } from './FirstProjectFields.js';
import { currentTab, ProjectPage, projectKey, projectTabs, taskPageRef } from './ProjectPage.js';
import { movedTab } from './ProjectFrame.js';
import {
  PROJECTS_PAGE_KEYS,
  KeyPrefixField,
  NewProjectDialog,
  NewProjectNameHint,
  ProjectsPage,
  currentMilestone,
  currentTaskKey,
  keyPrefixError,
  keyPrefixProblem,
  latestRunPerProject,
  projectColumns,
  projectGrid,
  shownFilters,
  suggestedKeyPrefix,
  visibleProjects,
} from './ProjectsPage.js';
import { renderBothModes } from '../ui/renderModes.js';
import { milestonesKey } from './milestones/milestonesQuery.js';
import { preloadPages } from '../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const project = (over: Partial<Project>): Project =>
  ({
    id: 'P1',
    version: 3,
    slug: 'shop',
    key_prefix: 'SHO',
    name: 'Shop',
    description: '',
    status: 'active',
    priority: 0,
    created_at: '2026-11-20T10:00:00.000Z',
    config_overrides: {},
    definition_of_done: '',
    ...over,
  }) as Project;

const milestone = (over: Partial<MilestoneView>): MilestoneView =>
  ({
    id: 'M1',
    key: 'M1',
    title: 'MVP',
    order: 1,
    status: 'open',
    progress: { total: 10, done: 4, cancelled: 2, open: 4 },
    ...over,
  }) as MilestoneView;

function render(path: string, fill: (c: QueryClient) => void, el = <ProjectsPage />) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects" element={el} />
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('projects list helpers', () => {
  it('filters by status (archived only on its own chip) and sorts', () => {
    const list = [
      project({ id: 'a', name: 'Beta', priority: 1, created_at: '2026-11-01T00:00:00Z' }),
      project({ id: 'b', name: 'Alpha', priority: 5, created_at: '2026-11-02T00:00:00Z' }),
      project({ id: 'c', name: 'Old', status: 'archived' }),
      project({ id: 'd', name: 'Held', status: 'paused' }),
    ];
    expect(visibleProjects(list, 'all', 'priority').map((p) => p.id)).toEqual(['b', 'a', 'd']);
    expect(visibleProjects(list, 'all', 'name').map((p) => p.name)).toEqual(['Alpha', 'Beta', 'Held']);
    expect(visibleProjects(list, 'archived', 'name').map((p) => p.id)).toEqual(['c']);
    expect(visibleProjects(list, 'paused', 'name').map((p) => p.id)).toEqual(['d']);
    // Pinned projects first, in pin order (task 539).
    expect(visibleProjects(list, 'all', 'name', ['d', 'a']).map((p) => p.id)).toEqual(['d', 'a', 'b']);
  });

  it('current milestone = first not done by order', () => {
    expect(
      currentMilestone([
        milestone({ key: 'M2', order: 2 }),
        milestone({ key: 'M1', order: 1, status: 'done' }),
        milestone({ key: 'M3', order: 3 }),
      ])?.key,
    ).toBe('M2');
    expect(currentMilestone([])).toBeUndefined();
  });

  it('slug preview uses the master rules (Cyrillic transliterated)', () => {
    expect(slugify('SyncMusic')).toBe('sync-music');
    expect(slugify('Квартирна бухгалтерія')).toBe('kvartyrna-bukhhalteriya');
  });
});

describe('ProjectsPage (task 62)', () => {
  it('rows show the current task, milestone progress, last run and tokens today', () => {
    const html = render('/projects', (c) => {
      c.setQueryData(PROJECTS_KEY, [
        project({}),
        project({ id: 'P2', slug: 'arch', name: 'Archived one', status: 'archived' }),
      ]);
      c.setQueryData(PROJECTS_PAGE_KEYS.runs, [
        { id: 'R1', project_id: 'P1', mode: 'test', status: 'succeeded', created_at: '2026-11-26T10:00:00Z' },
      ]);
      c.setQueryData(PROJECTS_PAGE_KEYS.stats, {
        groups: [{ key: { project_id: 'P1' }, input: 9000, output: 1000 }],
      });
      c.setQueryData(currentTaskKey('P1'), { key: 'SHO-7', title: 'Checkout with VAT' });
      c.setQueryData(milestonesKey('P1'), [milestone({})]);
    });
    expect(html).toContain('Shop');
    expect(html).toContain('SHO-7');
    expect(html).toContain('Checkout with VAT');
    expect(html).toContain('4/8');
    expect(html).toContain('>test<');
    expect(html).toContain('10k');
    expect(html).not.toContain('Archived one');
    expect(html).toContain('aria-haspopup="menu"');
    // No counts line above the chips, no pill for the usual status (VM-2753).
    expect(html).not.toContain('1 active');
    expect(html).not.toContain('>active<');
    expect(html).toContain('> New');
  });

  it('the row knows nothing before its reads answered, and says why after they failed (VM-2738)', () => {
    const keys = [PROJECTS_PAGE_KEYS.runs, PROJECTS_PAGE_KEYS.stats, currentTaskKey('P1'), milestonesKey('P1')];
    const page = (fail: boolean) =>
      render('/projects', (c) => {
        c.setQueryData(PROJECTS_KEY, [project({})]);
        if (!fail) return;
        c.setDefaultOptions({ queries: { retryOnMount: false } });
        for (const queryKey of keys)
          c.getQueryCache()
            .build(c, { queryKey: queryKey as readonly unknown[] })
            .setState({ status: 'error', error: new Error('Database is locked.'), fetchStatus: 'idle' });
      });
    for (const html of [page(false), page(true)])
      for (const made of ['no milestone', 'no runs yet', 'no task in progress']) expect(html).not.toContain(made);
    expect(page(false).match(/data-testid="unread"/g)).toHaveLength(4);
    expect(page(true).match(/title="Could not load: Database is locked."/g)).toHaveLength(4);
  });

  it('empty list invites to create a project', () => {
    expect(render('/projects', (c) => c.setQueryData(PROJECTS_KEY, []))).toContain('No projects yet');
  });

  it('an empty status names itself, not a failed search; a paused project says so in its row (VM-2753)', () => {
    const page = (path: string, list: Project[]) => render(path, (c) => c.setQueryData(PROJECTS_KEY, list));
    for (const status of ['active', 'paused', 'done', 'archived'])
      expect(page(`/projects?status=${status}`, [])).toContain(`No ${status} projects`);
    expect(page('/projects', [project({ status: 'archived' })])).toContain('All projects are archived');
    expect(page('/projects', [project({ status: 'paused' })])).toContain('>paused<');
  });

  it('a list that did not load shows no counts; a failed read says so and offers Retry (VM-2087)', () => {
    const loading = render('/projects', () => {});
    expect(loading).toContain('Loading…');
    expect(loading).not.toContain('0 projects');
    expect(loading).not.toMatch(/font-mono text-tx3">0</);
    const failed = render('/projects', (c) => {
      // An errored query stays errored on mount (the page's own Retry asks again).
      c.setQueryDefaults(PROJECTS_KEY, { retryOnMount: false });
      c.getQueryCache()
        .build(c, { queryKey: PROJECTS_KEY })
        .setState({ status: 'error', error: new Error('Internal error.'), fetchStatus: 'idle' });
    });
    expect(failed).toContain('Could not load the projects: Internal error.');
    expect(failed).toContain('>Retry</button>');
    expect(failed).not.toContain('0 projects');
    expect(failed).not.toMatch(/font-mono text-tx3">0</);
  });
});

describe('ProjectPage while the project loads (VM-2815)', () => {
  const tabs = (html: string) => html.split('aria-label="Project sections"')[1]?.split('</nav>')[0] ?? '';

  it('the tabs and grey blocks stand at once, the open tab is marked', () => {
    const html = render('/projects/shop/board', () => {});
    expect(tabs(html)).toMatch(/aria-current="page"[^>]*>Board/);
    expect(tabs(html)).toContain('href="/projects/shop/runs"');
    expect(html).toContain('data-testid="skeleton"');
  });

  it('a path only workshops have shows the tabs of a workshop', () => {
    expect(tabs(render('/projects/tv/chats/R1', () => {}))).toMatch(/aria-current="page"[^>]*>Chat/);
  });

  it('a project the list knows already opens as itself; an unknown one keeps loading', () => {
    const list = [project({ id: 'P1', slug: 'shop', status: 'paused' })];
    const shop = render('/projects/shop/runs', (c) => c.setQueryData(PROJECTS_KEY, list));
    expect(shop).toContain('>paused<');
    const other = render('/projects/other/runs', (c) => c.setQueryData(PROJECTS_KEY, list));
    expect(other).not.toContain('>paused<');
    expect(other).toContain('data-testid="skeleton"');
  });
});

describe('ProjectPage frame (task 62)', () => {
  it('old tab URLs move to their new homes with their query; workshops keep Chat and Runbooks (VM-1440)', () => {
    const moved = (rest: string, search = '', kind: Project['kind'] = 'product') =>
      movedTab(kind, 'shop', rest, search)?.to ?? null;
    expect(moved('lanes')).toBe('/projects/shop/board?view=lanes');
    expect(moved('milestones', '?m=M1')).toBe('/projects/shop/board?m=M1&view=milestones');
    expect(moved('milestones', '?view=graph')).toBe('/projects/shop/board?view=milestones&graph=1');
    expect(moved('inbox')).toBe('/inbox?project=shop');
    expect(moved('chats/R1')).toBe('/projects/shop/controller?chat=R1');
    expect(moved('chats')).toBe('/projects/shop/controller');
    expect(moved('containers')).toBe('/projects/shop/workbench/containers');
    expect(moved('repos')).toBe('/projects/shop/settings?section=repos');
    expect(moved('pipelines')).toBe('/projects/shop/automation/pipelines');
    expect(moved('pipelines/deploy/runs/R2')).toBe('/projects/shop/automation/pipelines/deploy/runs/R2');
    expect(moved('automations')).toBe('/projects/shop/automation#rules');
    expect(moved('runbooks')).toBe('/projects/shop/automation#runbooks');
    for (const rest of ['', 'controller', 'board', 'runs/R1', 'workbench/files', 'memory', 'automation', 'settings']) {
      expect(moved(rest)).toBeNull();
    }
    expect(moved('chats/R1', '', 'workshop')).toBeNull();
    expect(moved('runbooks', '', 'workshop')).toBeNull();
    expect(moved('repos', '', 'workshop')).toBe('/projects/shop/settings?section=repos');
    expect(movedTab('product', 'shop', 'lanes', '')?.text).toBe('Lanes moved to Board › Lanes.');
    expect(movedTab('product', 'shop', 'repos', '')?.text).toBe('Repos moved to Settings › Repos & Git.');
  });

  it('a task page path (VM-1017) belongs to the Board tab and names its task', () => {
    expect(taskPageRef('tasks/SH-2')).toBe('SH-2');
    expect(taskPageRef('tasks/100%')).toBe('100%'); // decoded by the router: never again (VM-2566)
    expect(taskPageRef('tasks/')).toBeNull();
    expect(taskPageRef('board')).toBeNull();
    expect(currentTab(projectTabs('product'), 'tasks/SH-2').key).toBe('board');
    const html = render('/projects/shop/tasks/SH-2', (c) => c.setQueryData(projectKey('shop'), project({})));
    expect(html).toMatch(/aria-current="page"[^>]*href="\/projects\/shop\/board"/);
    expect(html).toContain('aria-label="Task page"');
  });

  it('header with name, rename, pause, run now and every tab; the active tab is marked', () => {
    const html = render('/projects/shop/board', (c) => c.setQueryData(projectKey('shop'), project({})));
    expect(html).not.toContain('>Shop</h2>'); // the name stands only in the shell's top bar (VM-2756)
    expect(html).toContain('aria-label="Rename project"');
    expect(html).toContain('Pause');
    // "now" is screen-reader only on phones (VM-1440: the phone header says Run).
    expect(html).toMatch(/Run<span class="max-md:sr-only"> now<\/span>/);
    // Nine tabs, no More (VM-1440, design VM-1426); the moved ones are not tabs any more.
    for (const path of [
      'controller',
      'board',
      'runs',
      'gallery',
      'builds',
      'workbench',
      'memory',
      'automation',
      'settings',
    ]) {
      expect(html).toContain(`href="/projects/shop/${path}"`);
    }
    for (const path of ['milestones', 'lanes', 'inbox', 'chats', 'containers', 'repos', 'pipelines', 'runbooks']) {
      expect(html).not.toContain(`href="/projects/shop/${path}"`);
    }
    expect(html).not.toMatch(/aria-expanded="[a-z]+"[^>]*>More/);
    expect(projectTabs('product').map((t) => t.label)).toEqual([
      'Controller',
      'Board',
      'Runs',
      'Gallery',
      'Builds',
      'Workbench',
      'Memory',
      'Automation',
      'Settings',
    ]);
    // Needs you: hidden at 0, the open count of this project otherwise, to the Inbox filtered to it.
    expect(html).not.toContain('Needs you');
    const asked = render('/projects/shop/board', (c) => {
      c.setQueryData(projectKey('shop'), project({}));
      c.setQueryData(['inbox', 'open-by-project'], { [project({}).id]: 2, other: 5 });
    });
    expect(asked).toMatch(/<a aria-label="Needs you: 2 open inbox items"[^>]*href="\/inbox\?project=shop"/);
    expect(html).toMatch(
      /aria-current="page"[^>]*href="\/projects\/shop\/board"|href="\/projects\/shop\/board"[^>]*aria-current="page"/,
    );
    // The Board tab renders the task board (task 63).
    expect(html).toContain('aria-label="Search tasks"');
  });

  it('the controller tab is the default; a paused project offers Resume', () => {
    const html = render('/projects/shop', (c) => {
      c.setQueryData(projectKey('shop'), project({ status: 'paused' }));
      c.setQueryData(['projects', project({}).id, 'controller'], null); // no session yet (task 406)
    });
    expect(html).toContain('vibem controller say');
    // VM-2104: the slug is a code of its own that may wrap; the command before it does not break (VM-708).
    expect(html).toMatch(
      /<code class="[^"]*">vibem controller say &quot;…&quot; -p<\/code> <code data-wrap="true" class="[^"]*">shop<\/code>\./,
    );
    // VM-1028: the line wraps inside the card on phones (long name or slug).
    // VM-1263: and keeps the 72ch prose measure on wide screens.
    expect(html).toMatch(/<p class="mt-1 max-w-\[72ch\] \[overflow-wrap:anywhere\]">It plans milestones/);
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain('Your first message starts the session.');
    expect(html).not.toContain('coming in M5, task 76');
    expect(html).toContain('Resume');
  });
});

describe('new project dialog (task 413)', () => {
  const entry = (name: string, kind: string, is_default = false) => ({ name, kind, is_default });
  it('offers the git providers when there is a choice, the default preselected; none only when it is the default', () => {
    const html = render(
      '/projects',
      (c) =>
        c.setQueryData(GIT_PROVIDERS_KEY, [
          entry('none', 'none'),
          entry('builtin', 'builtin', true),
          entry('gitea-home', 'gitea'),
        ]),
      <NewProjectDialog onClose={() => undefined} />,
    );
    expect(html).toContain('Git provider');
    expect(html).toMatch(/<option value="builtin"[^>]*selected[^>]*>builtin · Built-in \(default\)/);
    expect(html).toContain('gitea-home · Gitea');
    expect(html).not.toContain('value="none"');
    const single = render(
      '/projects',
      (c) => c.setQueryData(GIT_PROVIDERS_KEY, [entry('none', 'none'), entry('builtin', 'builtin', true)]),
      <NewProjectDialog onClose={() => undefined} />,
    );
    expect(single).not.toContain('Git provider');
  });
});

describe('new project dialog from the first-run checklist (VM-1859)', () => {
  it('offers the shared new and existing repository choices', () => {
    const html = render('/projects', () => undefined, <NewProjectDialog onClose={() => undefined} />);
    expect(html).toContain('aria-label="Project source"');
    expect(html).toContain('New project');
    // The choice is not named like the dialog (VM-2747).
    expect(html).toContain('Empty repository');
    expect(html).toContain('Existing repository');
    expect(html).not.toContain('Repository URL');
    // The Name field stops at the master's limit (VM-2067: it took 200, the API refuses more than 100).
    expect(html).toMatch(new RegExp(`<input[^>]*maxLength="${TEXT_LIMITS.name}"[^>]*>`, 'i'));
    expect(html).not.toMatch(/maxLength="200"/i);

    const existing: FirstProjectForm = {
      source: 'existing',
      description: '',
      name: 'Shop',
      url: 'https://git.example.com/team/shop.git',
      credential: null,
      template: 'generic',
      sample: false,
    };
    const form = render(
      '/projects',
      () => undefined,
      <FirstProjectFields form={existing} setForm={() => undefined} problem={null} intro={false} showSample={false} />,
    );
    expect(form).toContain('Repository URL');
    expect(form).toContain('Credential');
  });
});

describe('key prefix of a new project (VM-2819)', () => {
  const taken = [project({}), project({ slug: 'photo-backup', name: 'Photo Backup', key_prefix: 'PB' })];
  it('suggests what the master takes: from the slug it will get, with a free number', () => {
    expect(suggestedKeyPrefix('  ', taken)).toBe('');
    expect(suggestedKeyPrefix('Sync Music', taken)).toBe('SM');
    expect(suggestedKeyPrefix('Pixel Bench', taken)).toBe('PB2');
    expect(suggestedKeyPrefix('Shop', taken)).toBe('S2');
  });

  it('an invalid or taken prefix is refused with the reason, also when only the master knows', () => {
    expect(keyPrefixProblem('OK1', taken)).toBeNull();
    for (const bad of ['1A', 'A-B', 'ÄB', 'ABCDEFGHIJK']) expect(keyPrefixProblem(bad, taken)).toContain('Use 1 to 10');
    expect(keyPrefixProblem('SHO', taken)).toBe('SHO is already used by Shop.');
    const refused = new ApiError(409, 'conflict', 'key prefix X is already used by another project', {
      field: 'key_prefix',
    });
    expect(keyPrefixError(refused)).toBe('Key prefix X is already used by another project.');
    expect(keyPrefixError(new ApiError(409, 'conflict', 'other'))).toBeNull();
    const html = renderToString(
      <KeyPrefixField value="SHO" suggested="SM" error="SHO is already used by Shop." onChange={() => undefined} />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toMatch(/role="alert"[^>]*>SHO is already used by Shop\./);
  });

  it('sits under More options, in expert mode only', () => {
    const { simple, expert } = renderBothModes(<NewProjectDialog onClose={() => undefined} />);
    expect(expert).toContain('More options');
    expect(expert).toContain('Key prefix');
    expect(simple).not.toContain('Key prefix');
  });
});

describe('latestRunPerProject (VM-696)', () => {
  // The audit's master: the newest 200 runs (and many more) are all Shop's; Sync Music and the flat project have
  // older runs, TCL none.
  const run = (id: string, project_id: string, mode = 'dev') => ({ id, project_id, mode, status: 'succeeded' }) as Run;
  const all = [
    ...Array.from({ length: 320 }, (_, i) => run(`shop-${i}`, 'shop')),
    run('music-design', 'music', 'design'),
    run('flat-test', 'flat', 'test'),
    run('music-old', 'music'),
  ];
  /** `GET /runs` as the master answers it: newest first, `project`, `limit`. */
  const list = (calls: Record<string, string | number>[]) => async (query: Record<string, string | number>) => {
    calls.push(query);
    return all.filter((r) => !query.project || r.project_id === query.project).slice(0, Number(query.limit));
  };

  it('gives every project with runs its own latest run, however many newer runs another project has', async () => {
    const calls: Record<string, string | number>[] = [];
    const latest = await latestRunPerProject(['shop', 'music', 'flat', 'tcl'], list(calls));
    expect(new Map(latest.map((r) => [r.project_id, r.id]))).toEqual(
      new Map([
        ['shop', 'shop-0'],
        ['music', 'music-design'],
        ['flat', 'flat-test'],
      ]),
    );
    // One page of all projects, then one limit=1 query per project missing from it; none for Shop.
    expect(calls).toEqual([
      { limit: 200 },
      { project: 'music', limit: 1 },
      { project: 'flat', limit: 1 },
      { project: 'tcl', limit: 1 },
    ]);
  });

  it('asks no project of its own when the newest page has them all', async () => {
    const calls: Record<string, string | number>[] = [];
    expect(await latestRunPerProject(['shop'], list(calls))).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('the row says when the project last ran, never no runs yet, with its run from the per-project query', async () => {
    const latest = await latestRunPerProject(['shop', 'music'], list([]));
    const c = new QueryClient();
    c.setQueryData(PROJECTS_KEY, [
      project({ id: 'shop', slug: 'shop', name: 'Shop' }),
      project({ id: 'music', slug: 'music', name: 'Sync Music' }),
    ]);
    c.setQueryData(PROJECTS_PAGE_KEYS.runs, latest);
    c.setQueryData(PROJECTS_PAGE_KEYS.stats, { groups: [] });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location="/projects">
          <ProjectsPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('no runs yet');
    expect(html).toContain('design');
  });
});

describe('new project name hint (VM-2070)', () => {
  const projects = [
    { slug: 'shop', name: 'Shop' },
    { slug: 'sync-music', name: 'Sync Music' },
    { slug: 'sync-music-2', name: 'Sync Music' },
    { slug: 'old-blog', name: 'Old blog', status: 'deleted' as const },
  ];
  const hint = (name: string, source: 'new' | 'existing' = 'new') =>
    renderToString(<NewProjectNameHint name={name} source={source} projects={projects} />).replace(/<!-- -->/g, '');

  it('a free name shows its slug', () => {
    expect(hint('Garden planner')).toContain(
      'Folder and repos: <span class="whitespace-nowrap font-mono text-tx2">garden-planner</span>',
    );
    expect(hint('Garden planner')).not.toContain('already exists');
  });

  it('a name in use names the project and the slug the master will really give', () => {
    const shop = hint(' shop ');
    expect(shop).toContain(
      'A project named “Shop” already exists (<span class="whitespace-nowrap font-mono">shop</span>)',
    );
    expect(shop).toContain('This one gets folder and repos <span class="whitespace-nowrap font-mono">shop-2</span>');
    expect(hint('Sync Music')).toContain('<span class="whitespace-nowrap font-mono">sync-music-3</span>');
  });

  it('a different name whose slug is taken says so', () => {
    const html = hint('Shop!');
    expect(html).toContain('<span class="whitespace-nowrap font-mono">shop</span> is taken.');
    expect(html).toContain('<span class="whitespace-nowrap font-mono">shop-2</span>');
  });

  it('a long slug may break instead of overflowing the dialog', () => {
    const long = 'A very long project name that keeps going and going on';
    expect(hint(long)).toMatch(/class="break-all font-mono text-tx2">a-very-long-project-name/);
  });

  it('an existing repository with a used name or slug gets the same warning (VM-2553)', () => {
    for (const name of [' shop ', 'Shop!', 'Old blog']) {
      expect(hint(name, 'existing')).toBe(hint(name));
      expect(hint(name, 'existing')).toContain('text-yellow');
      expect(hint(name, 'existing')).not.toContain('will be attached');
    }
    expect(hint('Garden planner', 'existing')).toContain('The repository will be attached');
  });

  it('a project in the trash still holds its slug (VM-2553)', () => {
    const html = hint('Old blog');
    expect(html).toContain('A project named “Old blog” is in the trash (');
    expect(html).toContain('<span class="whitespace-nowrap font-mono">old-blog-2</span>');
  });

  it('empty names keep their hints', () => {
    expect(hint('  ')).toContain('Folder and repos are created automatically');
    expect(hint('  ', 'existing')).toContain('The repository will be attached');
  });
});

describe('a failed project read (VM-2093)', () => {
  const failed = (error: Error) => (c: QueryClient) => {
    c.setDefaultOptions({ queries: { retryOnMount: false } });
    c.setQueryData(projectKey('shop'), undefined);
    c.getQueryCache()
      .build(c, { queryKey: projectKey('shop') })
      .setState({ status: 'error', error, fetchStatus: 'idle' });
  };

  it('a 500 or 403 is "Project not loaded" with the reason and Retry, not "Project not found"', () => {
    for (const err of [new ApiError(500, 'internal', 'Internal error'), new ApiError(403, 'permission_denied', 'x')]) {
      const html = render('/projects/shop/board', failed(err));
      expect(html).toContain('Project not loaded');
      expect(html).not.toContain('Project not found');
      expect(html).toContain('Retry');
      expect(html).toContain('All projects');
    }
  });

  it('an unknown slug or a 404 stays "Project not found" without Retry', () => {
    const gone = render('/projects/shop/board', (c) => c.setQueryData(projectKey('shop'), null));
    expect(gone).toContain('Project not found');
    expect(gone).toContain('There is no project “shop”.');
    expect(gone).not.toContain('Retry');
    const html = render('/projects/shop/board', failed(new ApiError(404, 'not_found', 'project not found')));
    expect(html).toContain('Project not found');
    expect(html).not.toContain('Retry');
  });
});

describe('Projects list in both modes (VM-2204)', () => {
  it('column set: six in expert mode; four in simple mode, Milestone only when a project has one', () => {
    expect(projectColumns(false, false)).toEqual(['project', 'task', 'milestone', 'run', 'today', 'menu']);
    expect(projectColumns(true, false)).toEqual(['project', 'task', 'run', 'menu']);
    expect(projectColumns(true, true)).toEqual(['project', 'task', 'milestone', 'run', 'menu']);
    // One grid track per column, so the cells stay in their columns.
    for (const cols of [projectColumns(false, true), projectColumns(true, false), projectColumns(true, true)]) {
      const tracks = /grid-cols-\[(.+)\]/.exec(projectGrid(cols))![1]!.split('_');
      expect(tracks).toHaveLength(cols.length);
    }
  });

  it('status chips: All, the chosen one and those with a project', () => {
    const count = (f: string) => ({ all: 3, active: 3, paused: 0, done: 0, archived: 0, trash: 0 })[f];
    expect(shownFilters('all', count)).toEqual(['all', 'active']);
    expect(shownFilters('trash', count)).toEqual(['all', 'active', 'trash']);
    expect(shownFilters('all', () => undefined)).toEqual(['all']);
  });

  it('rows: simple mode drops key · priority, the task key, the mode pill, Today and an empty Milestone', () => {
    const seed = (c: QueryClient) => {
      c.setQueryData(PROJECTS_KEY, [project({})]);
      c.setQueryData(PROJECTS_PAGE_KEYS.runs, [
        { id: 'R1', project_id: 'P1', mode: 'test', status: 'succeeded', created_at: '2026-11-26T10:00:00Z' },
      ]);
      c.setQueryData(PROJECTS_PAGE_KEYS.stats, { groups: [{ key: { project_id: 'P1' }, input: 9000, output: 1000 }] });
      c.setQueryData(currentTaskKey('P1'), { key: 'SHO-7', title: 'Checkout with VAT' });
      c.setQueryData(milestonesKey('P1'), []);
    };
    const { simple, expert } = renderBothModes(<ProjectsPage />, { location: '/projects', seed });
    for (const text of ['SHO-7', '>test<', '10k', '>Today<', '>Milestone<', 'no milestone', '<select'])
      expect(expert).toContain(text);
    for (const text of ['SHO-7', '>test<', '10k', '>Today<', '>Milestone<', 'no milestone', '<select'])
      expect(simple).not.toContain(text);
    for (const html of [simple, expert]) {
      expect(html).toContain('Checkout with VAT');
      expect(html).toContain('succeeded');
    }
    expect(simple).toContain('>Sort</button>');
  });
});
