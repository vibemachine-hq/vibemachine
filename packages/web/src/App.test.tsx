// Web shell (task 60): navigation, rail on dense screens, auth screens, live-event helpers, theme resolution.
import { MutationObserver, QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { NODE_RUN_MODES, RUN_MODES } from '@vibem/shared';
import { AppRoutes, makeQueryClient, onUnauthorized } from './App.js';
import { SetupWizard } from './auth/SetupWizard.js';
import { ApiError, errorMessage } from './lib/api.js';
import { LoginPage, ME_KEY, gateView, loginError } from './auth/AuthGate.js';
import { backoffMs, domainTypeOf, domainsOf, eventsUrl } from './lib/events.js';
import { resolveTheme, storedTheme } from './lib/theme.js';
import { badgeText, isActive, titleOf } from './shell/nav.js';
import {
  defaultRail,
  healthBadgeLabel,
  remaining,
  sidebarLimit,
  sidebarMetaLabel,
  sidebarProjects,
} from './shell/Shell.js';
import { preloadPages } from './ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const render = (path: string, client = new QueryClient()) =>
  renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={path}>
        <AppRoutes />
      </StaticRouter>
    </QueryClientProvider>,
  );

describe('a session signed out while the app is open (VM-2089)', () => {
  const stale = (c: QueryClient) => c.getQueryState(ME_KEY)?.isInvalidated;
  it('a 401 on any query asks /auth/me again; 403, other errors and /auth/me itself do not', async () => {
    const c = makeQueryClient();
    c.setQueryData(ME_KEY, { authenticated: true });
    const fail = (key: string[], err: unknown) =>
      c.fetchQuery({ queryKey: key, queryFn: () => Promise.reject(err), retry: false }).catch(() => undefined);
    await fail(['inbox'], new ApiError(403, 'forbidden', 'Permission denied.'));
    await fail(['nodes'], new Error('network'));
    expect(stale(c)).toBe(false);
    await fail(['tasks'], new ApiError(401, 'unauthorized', 'Authentication required.'));
    expect(stale(c)).toBe(true);
  });
  it('a 401 on a write too; the /auth/me query itself is left alone', () => {
    const c = makeQueryClient();
    c.setQueryData(ME_KEY, { authenticated: true });
    onUnauthorized(c, new ApiError(401, 'unauthorized', 'x'), ME_KEY);
    expect(stale(c)).toBe(false);
    onUnauthorized(c, new ApiError(401, 'unauthorized', 'x'));
    expect(stale(c)).toBe(true);
  });
  it('the gate: app when signed in; overlay when the session ended under the open app; the card otherwise', () => {
    expect(gateView({ authenticated: true }, false, false)).toBe('app');
    expect(gateView({ authenticated: false }, true, false)).toBe('overlay');
    expect(gateView({ authenticated: false }, false, false)).toBe('login');
    // Sign out on this device: the plain card, the app goes.
    expect(gateView({ authenticated: false }, true, true)).toBe('login');
  });
});

describe('offline actions (VM-2090)', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.unstubAllGlobals();
  });
  it('a write while the browser is offline fails at once instead of waiting to be sent later', async () => {
    onlineManager.setOnline(false);
    const c = makeQueryClient();
    let sent = 0;
    const m = new MutationObserver(c, {
      mutationFn: () => {
        sent++;
        return Promise.reject(new ApiError(0, 'network_error', 'Failed to fetch'));
      },
    });
    await expect(m.mutate()).rejects.toThrow('Failed to fetch');
    expect(sent).toBe(1);
    expect(m.getCurrentResult().isPaused).toBe(false);
    // Nothing is left to resume when the connection is back.
    onlineManager.setOnline(true);
    await c.resumePausedMutations();
    expect(sent).toBe(1);
  });
  it('a network error says "offline" when the browser knows it is', () => {
    const err = new ApiError(0, 'network_error', 'Failed to fetch');
    vi.stubGlobal('navigator', { onLine: false });
    expect(errorMessage(err)).toBe('You are offline: nothing was sent. Try again when the connection is back.');
    vi.stubGlobal('navigator', { onLine: true });
    expect(errorMessage(err)).toBe('The master is not reachable.');
  });
});

describe('health badge (VM-145)', () => {
  it('shows open system health items in the top bar on every page, linking to the filtered inbox', () => {
    const client = new QueryClient();
    client.setQueryData(['inbox', 'open-health-count'], 2);
    const html = render('/projects', client);
    expect(html).toContain('href="/inbox?type=health"');
    expect(html).toContain('aria-label="2 open system health items"');
    const none = new QueryClient();
    none.setQueryData(['inbox', 'open-health-count'], 0);
    expect(render('/projects', none)).not.toContain('open system health item');
    expect(healthBadgeLabel(1)).toBe('1 open system health item');
    expect(healthBadgeLabel(250)).toBe('200+ open system health items');
  });
});

describe('shell (task 60)', () => {
  it('renders every nav section with the current one marked; the open-inbox badge shows the count', () => {
    const client = new QueryClient();
    client.setQueryData(['inbox', 'open-count'], 3);
    const html = render('/inbox', client);
    for (const label of [
      'Dashboard',
      'Inbox',
      'Activity',
      'Projects',
      'Controller',
      'Nodes',
      'Integrations',
      'Activity · Jobs · History',
      'Settings',
    ]) {
      expect(html).toContain(label);
    }
    expect(html).toMatch(/aria-current="page"[^>]*href="\/inbox"|href="\/inbox"[^>]*aria-current="page"/);
    expect(html).toContain('3 open');
    expect(html).toContain('Ctrl K');
  });

  it('the Controller is the first menu entry on desktop, not nested (VM-1599)', () => {
    const labels = (html: string) => [...html.matchAll(/<a [^>]*href="(\/[^"?]*)"/g)].map((m) => m[1]);
    // Desktop sidebar: right after the logo (a link to /) come the entries, 'Needs me' (VM-1752) then the Controller.
    const inbox = render('/inbox');
    const sidebar = labels(inbox.slice(0, inbox.indexOf('<main')));
    expect(sidebar.slice(0, 6)).toEqual(['/', '/needs-me', '/controller', '/', '/inbox', '/projects']);
    expect(inbox).not.toMatch(/Global controller/i);
  });

  it("the first Tab stop is 'Skip to content', before the sidebar, and its target #main is focusable (VM-2054)", () => {
    const html = render('/inbox');
    const first = html.match(/<(a|button|input|select|textarea)\b[^>]*>/)?.[0] ?? '';
    expect(first).toContain('href="#main"');
    expect(html.indexOf('Skip to content')).toBeLessThan(html.indexOf('<nav'));
    expect(html).toMatch(/<main[^>]*id="main"[^>]*tabindex="-1"|<main[^>]*tabindex="-1"[^>]*id="main"/i);
  });

  it("one h1 per page: the shell's top bar (VM-2056)", () => {
    const html = render('/inbox');
    expect(html.match(/<h1\b/g)).toHaveLength(1);
  });

  it('the phone tab bar: Controller first with its icon, one tap to /controller and active there; Nodes in More (VM-1720)', () => {
    const tabBar = (html: string) => html.slice(html.lastIndexOf('<nav aria-label="Main"'));
    const tabs = (html: string) => [...tabBar(html).matchAll(/<a [^>]*href="(\/[^"?]*)"/g)].map((m) => m[1]);
    // 'Needs me' is the first tab (VM-1752), the Inbox a More row.
    expect(tabs(render('/inbox'))).toEqual(['/needs-me', '/controller', '/', '/projects', '/more']);
    const chat = tabBar(render('/controller'));
    expect(chat).toMatch(
      /<a aria-current="page"[^>]*href="\/controller"[^>]*>[\s\S]*?lucide-bot[\s\S]*?Controller<\/a>/,
    );
    expect(chat.match(/aria-current="page"/g)).toHaveLength(1);
    // Nodes left the bar for More; More is active on it, like on the other screens it lists.
    const more = render('/more');
    const rows = [
      ...more.slice(more.indexOf('<main'), more.indexOf('</main>')).matchAll(/<a [^>]*href="(\/[^"?]*)"/g),
    ].map((m) => m[1]);
    // The Inbox left the bar for 'Needs me' (VM-1752): it heads More; the Gallery (VM-3126) and Nodes follow.
    expect(rows.slice(0, 3)).toEqual(['/inbox', '/gallery', '/nodes']);
    expect(rows).not.toContain('/controller');
    expect(tabBar(render('/nodes'))).toMatch(/<a [^>]*aria-current="page"[^>]*href="\/more"/);
  });

  it('shows the red danger banner while a switch is on, nothing otherwise (task 319)', () => {
    const off = new QueryClient();
    off.setQueryData(['config', 'danger'], { active: [], warning: 'w' });
    expect(render('/', off)).not.toContain('role="alert"');
    const on = new QueryClient();
    on.setQueryData(['config', 'danger'], {
      active: [
        {
          switch: 'allow_approvals',
          layer: 'project',
          project_id: 'P',
          project_name: 'Shop',
          until: null,
          banner: 'Controllers can approve gated actions (Shop)',
        },
      ],
      warning: 'w',
    });
    const html = render('/', on);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Controllers can approve gated actions (Shop)');
    expect(html).toContain('until turned off');
    expect(html).toContain('Turn off');
    expect(remaining(new Date(Date.now() + 65 * 60_000).toISOString())).toBe('1 h 05 min');
  });

  it('the sidebar keeps one width on every page (no per-page rail, task 369); unknown paths say so', () => {
    // Server render: no window width → the full sidebar on every route.
    expect(render('/nodes')).toContain('w-[232px]');
    expect(render('/projects/shop/board')).toContain('w-[232px]');
    expect(render('/')).toContain('w-[232px]');
    expect(render('/no/such/page')).toContain('Page not found');
    // Signing in on a bookmarked /login goes home instead of "Page not found" (task 465).
    expect(render('/login')).not.toContain('Page not found');
  });

  it('the glossary route lists the shared plain-language definitions', () => {
    const html = render('/glossary');
    expect(html).toContain('Plain-language explanations of terms');
    // One h1 (the top bar's) and one main region (VM-2693).
    expect([html.match(/<h1/g)?.length, html.match(/<main/g)?.length]).toEqual([1, 1]);
    expect(html).toContain('A lane groups tasks that can be worked on in parallel.');
    expect(html).toContain('id="work-cycle-mode"');
  });

  it('sidebar projects: live first, then priority; truncation keeps the open project (tasks 378, 391)', () => {
    const projects = [
      { id: 'A', slug: 'a', name: 'Alpha', status: 'active', priority: 2 },
      { id: 'B', slug: 'b', name: 'Beta', status: 'paused', priority: 1 },
      { id: 'C', slug: 'c', name: 'Gamma', status: 'archived', priority: 0 },
      { id: 'D', slug: 'd', name: 'Delta', status: 'active', priority: 3 },
    ] as const;
    const { items: list, total } = sidebarProjects([...projects], [
      { project_id: 'A', status: 'running', mode: 'dev' },
    ] as never);
    // A live run comes first (task 391), then priority.
    expect(list).toEqual([
      { id: 'A', slug: 'a', name: 'Alpha', dot: 'green', meta: 'dev' },
      { id: 'B', slug: 'b', name: 'Beta', dot: 'yellow', meta: 'paused' },
      { id: 'D', slug: 'd', name: 'Delta', dot: 'gray', meta: 'idle' },
    ]);
    expect(total).toBe(3);
    const one = sidebarProjects([...projects], [], 1);
    expect(one.items.map((p) => p.slug)).toEqual(['b']);
    expect(one.total).toBe(3);
    // The open project stays visible even past the limit.
    expect(sidebarProjects([...projects], [], 2, 'd').items.map((p) => p.slug)).toEqual(['b', 'd']);
    // A paused project whose last run still finishes: paused dot, the run's mode (task 410).
    const paused = sidebarProjects([...projects], [{ project_id: 'B', status: 'running', mode: 'dev' }] as never);
    expect(paused.items[0]).toEqual({ id: 'B', slug: 'b', name: 'Beta', dot: 'yellow', meta: 'dev' });
  });

  it('sidebar projects: every run mode fits the 6-character mode column (VM-2048)', () => {
    for (const mode of [...RUN_MODES, ...NODE_RUN_MODES, 'paused', 'done', 'idle']) {
      expect(sidebarMetaLabel(mode).length, mode).toBeLessThanOrEqual(6);
    }
    expect(sidebarMetaLabel('controller')).toBe('ctrl');
    expect(sidebarMetaLabel('dev')).toBe('dev');
    // The row keeps the full mode for its labels.
    const r = sidebarProjects([{ id: 'A', slug: 'a', name: 'Alpha', status: 'active', priority: 1 }], [
      { project_id: 'A', status: 'running', mode: 'controller' },
    ] as never);
    expect(r.items[0]?.meta).toBe('controller');
  });

  it('sidebar projects: pinned first in pin order, archived pins left out, recently opened next (task 539)', () => {
    const projects = [
      { id: 'A', slug: 'a', name: 'Alpha', status: 'active', priority: 2 },
      { id: 'B', slug: 'b', name: 'Beta', status: 'paused', priority: 1 },
      { id: 'C', slug: 'c', name: 'Gamma', status: 'archived', priority: 0 },
      { id: 'D', slug: 'd', name: 'Delta', status: 'active', priority: 3 },
      { id: 'E', slug: 'e', name: 'Epsilon', status: 'done', priority: 4 },
    ] as const;
    const r = sidebarProjects([...projects], [], 6, null, { pinned: ['D', 'C', 'E'], recent: ['A'] });
    expect(r.pinned.map((p) => [p.slug, p.meta])).toEqual([
      ['d', 'idle'],
      ['e', 'done'],
    ]);
    // Recently opened Alpha before Beta (which has the better priority); pinned Delta is not repeated.
    expect(r.items.map((p) => p.slug)).toEqual(['a', 'b']);
    expect(r.total).toBe(3);
    // The open project's own visit does not move it while its page loads (zero shift).
    expect(sidebarProjects([...projects], [], 6, 'a', { recent: ['A'] }).items.map((p) => p.slug)).toEqual([
      'b',
      'a',
      'd',
    ]);
    // Two headings and the pinned rows count against the space.
    expect(sidebarLimit(583, 9 + 2, 10, 6, 2)).toBe(1);
  });

  it('sidebar limit fits the list height and keeps a row for All projects (task 397)', () => {
    // Not measured yet → the default.
    expect(sidebarLimit(0, 9, 10)).toBe(6);
    // 9 nav rows (324) + heading (40) + 6 rows (216) = 580: six projects fit, but the link needs a seventh row.
    expect(sidebarLimit(583, 9, 10)).toBe(5);
    expect(sidebarLimit(583, 9, 6)).toBe(6);
    // Plenty of room: the default cap; tiny: at least one.
    expect(sidebarLimit(2000, 9, 10)).toBe(6);
    expect(sidebarLimit(300, 9, 10)).toBe(1);
    // A 640 px window's lower rows (VM-2740): 11 entries, a pinned project, two more and the All projects link.
    expect(sidebarLimit(531, 11 + 1, 10, 6, 2, { row: 30, heading: 31 })).toBe(2);
  });

  it('nav helpers: active section, default rail, badge text, titles', () => {
    expect(isActive('/', '/')).toBe(true);
    expect(isActive('/', '/inbox')).toBe(false);
    expect(isActive('/projects', '/projects/shop/board')).toBe(true);
    expect(isActive('/projects', '/projectsx')).toBe(false);
    // One sidebar state for every page (task 369): only the window width picks the default.
    expect(defaultRail(1280)).toBe(false);
    expect(defaultRail(1024)).toBe(true);
    expect([badgeText(0), badgeText(undefined), badgeText(7), badgeText(250)]).toEqual([null, null, '7', '99+']);
    // A failed read is a '?', not nothing (VM-2086).
    expect(badgeText(null)).toBe('?');
    expect(titleOf('/projects/sync-music/board')).toBe('Projects');
    expect(titleOf('/controller')).toBe('Controller');
    expect(titleOf('/zzz')).toBe('Not found');
    expect(titleOf('/glossary')).toBe('Glossary');
    expect(titleOf('/glossaryx')).toBe('Not found');
  });
});

describe('auth screens (task 60, 225, 239)', () => {
  const wrap = (node: React.ReactNode) =>
    renderToString(<QueryClientProvider client={makeQueryClient()}>{node}</QueryClientProvider>);

  it('login explains the 48 h sliding session; setup asks for the setup code', () => {
    const login = wrap(<LoginPage />);
    expect(login).toContain('Sign in');
    expect(login).toContain('autoComplete="current-password"');
    expect(login).toContain('48 h after your last visit');
    const setup = wrap(<SetupWizard />);
    expect(setup).toContain('Setup code');
    expect(setup).toContain('Checking the install type…');
    expect(setup).not.toContain('docker logs vibem-master-1');
    expect(setup).not.toContain('journalctl -u vibemachine-master');
  });

  it('login errors say how many attempts are left and how long a lock-out lasts (task 387)', () => {
    const wrong = (left?: number) =>
      new ApiError(
        401,
        'unauthorized',
        'wrong password',
        left === undefined ? undefined : { remaining_attempts: left },
      );
    expect(loginError(wrong(3))).toBe('Wrong password. 3 attempts left before a lock-out.');
    expect(loginError(wrong(1))).toBe('Wrong password. 1 attempt left before a lock-out.');
    expect(loginError(wrong(0))).toContain('locked');
    expect(loginError(wrong())).toBe('Wrong password.');
    expect(loginError(new ApiError(429, 'rate_limited', 'too many', { retry_after_s: 600 }))).toBe(
      'Too many attempts. Try again in 10 min.',
    );
  });
});

describe('live events (task 60, 179)', () => {
  it('back-off doubles from 1 s to 30 s; events invalidate their domain and activity; URL keeps the last seq', () => {
    expect([0, 1, 2, 5, 10].map(backoffMs)).toEqual([1000, 2000, 4000, 30000, 30000]);
    expect(domainsOf('inbox.answered')).toEqual(['inbox', 'tasks', 'config-sync', 'needs-me', 'activity']);
    // The 'Needs me' queue follows chat requests too, not every run event (VM-1752).
    expect(domainsOf('run.chat_request')).toEqual(['runs', 'tasks', 'needs-me', 'activity']);
    // A run's start and end move the header's Running line, phase and cycle chip (VM-2050); its end changes costs and
    // usage (VM-2049) and may count a known failure (VM-2828); its transcript lines do neither.
    expect(domainsOf('run.started')).toEqual(['runs', 'tasks', 'scheduler', 'next-mode', 'cycle', 'lanes', 'activity']);
    expect(domainsOf('run.ended')).toEqual([
      'runs',
      'tasks',
      'usage',
      'accounts',
      'cycle',
      'diagnoses',
      'scheduler',
      'next-mode',
      'lanes',
      'activity',
    ]);
    expect(domainsOf('run.released')).toEqual([
      'runs',
      'tasks',
      'scheduler',
      'next-mode',
      'cycle',
      'lanes',
      'activity',
    ]);
    // Transcript entries and log lines refetch nothing, also inside an activity envelope (VM-2234).
    for (const type of ['run.event', 'run.log']) {
      expect(domainsOf(type)).toEqual([]);
      expect(domainsOf(domainTypeOf({ type, data: { run_id: 'R1', entries: [] } }))).toEqual([]);
      expect(domainsOf(domainTypeOf({ type: 'activity', data: { type } }))).toEqual([]);
    }
    expect(domainsOf('node.heartbeat')).toEqual(['nodes']);
    expect(domainsOf('config.changed')).toEqual([
      'config',
      'scheduler',
      'secrets',
      'backups',
      'config-sync',
      'activity',
    ]);
    expect(domainsOf('node.updated')).toEqual(['nodes', 'activity']);
    // Milestone queries are keyed `['milestones', …]`; task changes move milestone progress (task 64).
    expect(domainsOf('milestone.done')).toEqual(['milestones', 'tasks', 'activity']);
    expect(domainsOf('task.updated')).toEqual(['tasks', 'milestones', 'lanes', 'activity']);
    // Project changes can drop a pinned project (task 539); pin changes of another device refetch the pins.
    expect(domainsOf('project.updated')).toEqual([
      'projects',
      'preferences',
      'scheduler',
      'next-mode',
      'secrets',
      'activity',
    ]);
    expect(domainsOf('preferences.changed')).toEqual(['preferences', 'activity']);
    // Activity-only types (project.paused) arrive as `activity` envelopes carrying the row (task 502).
    expect(domainTypeOf({ type: 'activity', data: { type: 'project.paused', project_id: 'beta' } })).toBe(
      'project.paused',
    );
    expect(domainsOf(domainTypeOf({ type: 'activity', data: { type: 'project.resumed' } }))).toEqual([
      'projects',
      'preferences',
      'scheduler',
      'next-mode',
      'secrets',
      'activity',
    ]);
    expect(domainTypeOf({ type: 'activity', data: null })).toBe('activity');
    expect(domainTypeOf({ type: 'run.started', data: { type: 'x' } })).toBe('run.started');
    expect(eventsUrl({ protocol: 'https:', host: 'vm.lan' }, 42)).toBe(
      'wss://vm.lan/api/v1/events?alive=1&since_seq=42',
    );
    expect(eventsUrl({ protocol: 'http:', host: '10.0.1.140:3100' }, null)).toBe(
      'ws://10.0.1.140:3100/api/v1/events?alive=1',
    );
  });
});

describe('theme', () => {
  it('explicit setting wins, else the OS preference; unknown stored values mean system', () => {
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(storedTheme({ getItem: () => 'purple' })).toBe('system');
    expect(storedTheme({ getItem: () => 'dark' })).toBe('dark');
  });
});

describe('Activity, Jobs and History as one page (VM-1006)', () => {
  it('one navigation entry at the bottom of the sidebar; the page has the three as tabs, the current one marked', () => {
    const html = render('/activity/jobs');
    // The sidebar: the hub entry, no separate Activity or Jobs entries in the main list.
    expect(html.match(/Activity · Jobs · History/g)?.length).toBeGreaterThanOrEqual(1);
    expect(html).not.toMatch(/href="\/jobs"/);
    const tabs = html.slice(html.indexOf('aria-label="Activity, jobs and history"'));
    expect(tabs).toMatch(/href="\/activity"[^>]*>Activity</);
    expect(tabs).toMatch(
      /aria-current="page"[^>]*href="\/activity\/jobs"|href="\/activity\/jobs"[^>]*aria-current="page"/,
    );
    expect(tabs).toContain('href="/activity/history"');
    expect(titleOf('/activity/jobs')).toBe('Jobs');
    expect(titleOf('/activity/history')).toBe('History');
    expect(titleOf('/activity')).toBe('Activity');
    expect(isActive('/activity', '/activity/history')).toBe(true);
  });
});

describe('one name and one icon per destination (VM-1245)', () => {
  it("History is 'History' everywhere; no extra History link on Activity; More uses the sidebar's icon; Dashboard tab", () => {
    expect(titleOf('/activity/history')).toBe('History');
    expect(titleOf('/history')).toBe('History');
    const activity = render('/activity');
    expect(activity).not.toContain('History &amp; undo');
    // The hub's History tab is the only History link on the Activity tab.
    expect(activity.match(/href="\/activity\/history"/g)?.length).toBe(1);
    // Phone tab bar: the page's own name, no 'Home'.
    const tabs = activity.slice(activity.lastIndexOf('aria-label="Main"'));
    expect(tabs).toMatch(/href="\/"[^>]*>.*?Dashboard<\/a>/);
    expect(tabs).not.toMatch(/>Home</);
    // More's hub row draws the sidebar's Activity (pulse) icon, not the History clock.
    const more = render('/more');
    const row = more.slice(more.lastIndexOf('href="/activity"'));
    const icon = row.match(/class="lucide lucide-([a-z-]+)/)?.[1];
    expect(icon).toBe('activity');
    expect(more.slice(more.indexOf('<main'))).not.toContain('lucide-history');
  });
});
