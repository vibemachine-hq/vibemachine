// Dashboard (task 61): KPIs, live runs, needs-you ordering, node meters, accounts — rendered from preloaded queries.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Account, InboxItem, Node, Run, SchedulerStatus } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../auth/AuthGate.js';
import { PROJECTS_KEY } from '../ui/projects.js';
import { needsMeKey } from './needs-me/model.js';
import { NODES_KEYS } from './NodesPage.js';
import {
  sessionsNote,
  countDoneSince,
  DASH_KEYS,
  DashboardPage,
  idleText,
  inboxTone,
  liveWindow,
  nodesCardInSimple,
  nothingToCount,
  offlineRunsNote,
  runKpi,
  runsText,
  runProgress,
  topItems,
} from './DashboardPage.js';
import { SCHEDULER_KEY } from '../ui/scheduler.js';
import { nodeReports, runNodeDown } from '../ui/nodeDown.js';
import { renderBothModes } from '../ui/renderModes.js';

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const item = (over: Partial<InboxItem>): InboxItem =>
  ({
    id: 'I1',
    project_id: 'P1',
    type: 'question',
    title: 'Which database?',
    urgency: 'normal',
    blocking: false,
    status: 'open',
    created_at: iso(60_000),
    options: [],
    ...over,
  }) as InboxItem;

const run = (over: Partial<Run>): Run =>
  ({
    id: 'R1',
    project_id: 'P1',
    mode: 'dev',
    status: 'running',
    node_id: 'N1',
    account_id: 'A1',
    model: 'claude-opus-5-5',
    task_ids: [],
    created_at: iso(30 * 60_000),
    started_at: iso(30 * 60_000),
    usage: { input: 12_000, output: 3_000, cache_read: 0, cache_write: 0, cost_usd: 0.4 },
    commits: [{}, {}],
    control: null,
    ...over,
  }) as Run;

function render(fill: (c: QueryClient) => void) {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/">
        <DashboardPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('dashboard helpers', () => {
  it('needs-you puts urgent, blocking and approvals first, then the oldest', () => {
    const items = [
      item({ id: 'old', created_at: iso(9_000_000) }),
      item({ id: 'appr', type: 'approval', created_at: iso(1000) }),
      item({ id: 'urgent', urgency: 'urgent', created_at: iso(500) }),
      item({ id: 'block', blocking: true, created_at: iso(100) }),
    ];
    expect(topItems(items).map((i) => i.id)).toEqual(['urgent', 'block', 'appr']);
    expect(inboxTone(item({ type: 'approval' }))).toBe('ac');
    expect(inboxTone(item({ type: 'question', urgency: 'urgent' }))).toBe('red');
    // VM-383: the inbox's colours — health red, owner tasks orange, updates blue.
    expect(inboxTone(item({ type: 'health' }))).toBe('red');
    expect(inboxTone(item({ type: 'owner_task' }))).toBe('ac');
    expect(inboxTone(item({ type: 'update' }))).toBe('blue');
  });

  it('a 5 h window that started more than 5 h ago counts as empty', () => {
    const w = (start: string | null) =>
      liveWindow({
        usage_windows: {
          five_hour: { window_start: start, input: 9, output: 1, cache_read: 0, cache_write: 0, cost_usd: 1, runs: 2 },
        },
      } as Account).runs;
    expect(w(iso(60 * 60_000))).toBe(2);
    expect(w(iso(6 * 60 * 60_000))).toBe(0);
    expect(w(null)).toBe(0);
  });

  it('the run monitor is asked only for nodes that report (task 327)', () => {
    const now = Date.parse('2026-11-26T12:00:00Z');
    const n = (at: string | null, status = 'ready') =>
      ({ status, last_heartbeat: at ? { at } : null }) as unknown as Node;
    expect(nodeReports(n('2026-11-26T11:59:30Z'), now)).toBe(true);
    expect(nodeReports(n('2026-11-26T11:50:00Z'), now)).toBe(false);
    expect(nodeReports(n('2026-11-26T11:59:30Z', 'unreachable'), now)).toBe(false);
    expect(nodeReports(n(null), now)).toBe(false);
    expect(nodeReports(undefined, now)).toBe(false);
  });

  it('run progress against the time limit', () => {
    expect(runProgress(run({}), 120, NOW)).toEqual({ minutes: 30, pct: 25 });
    expect(runProgress(run({}), null, NOW).pct).toBeNull();
  });
});

describe('DashboardPage (task 61)', () => {
  const pi5 = (over: Partial<Node> = {}) =>
    ({
      id: 'N1',
      name: 'pi5-master',
      status: 'ready',
      last_heartbeat: { at: iso(5000), cpu: 41, ram: { total_mb: 8192, free_mb: 4096 }, temperature: 62 },
      runs_resources: { active_runs: 1 },
      capacity: { max_runs: 3 },
      problems: [],
      ...over,
    }) as unknown as Node;

  it('a live run card on an unreachable node is marked node offline; what it means stands once, in the Status card (VM-608, VM-2748)', () => {
    const down = pi5({ status: 'unreachable', last_heartbeat: { at: iso(7 * 60_000) } as Node['last_heartbeat'] });
    expect(runNodeDown(run({}), down)).toBe(true);
    expect(runNodeDown(run({}), pi5())).toBe(false);
    expect(runNodeDown(run({ status: 'succeeded' }), down)).toBe(false);
    expect(runNodeDown(run({ node_id: null }), undefined)).toBe(false);
    const fill = (node: Node) => (c: QueryClient) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(DASH_KEYS.runs, [run({})]);
      c.setQueryData(DASH_KEYS.config, { modes: { dev: { max_run_minutes: 120 } } });
      c.setQueryData(DASH_KEYS.nodes, [node]);
    };
    const html = render(fill(down));
    expect(html).toMatch(/title="node pi5-master unreachable · last seen 7 min ago"[^>]*>node offline</);
    expect(html).not.toContain('lost if it does not come back');
    expect(html).toContain('background:var(--tx3)');
    const healthy = render(fill(pi5()));
    expect(healthy).not.toContain('>node offline<');
    expect(healthy).toContain('background:var(--blue)');
    const cause = { node_id: down.id };
    expect(offlineRunsNote(cause, [run({}), run({ id: 'R2' })], [down])).toBe(
      'its 2 live runs are lost if it does not come back',
    );
    expect(offlineRunsNote(cause, [run({})], [pi5()])).toBeNull();
    expect(offlineRunsNote({ node_id: null }, [run({})], [down])).toBeNull();
  });

  it("a live run's time bar takes the limit fixed at its start, not today's global one (VM-2731)", () => {
    const label = (over: Partial<Run>) =>
      /time used: [^"]+/.exec(
        render((c) => {
          c.setQueryData(DASH_KEYS.runs, [run({ started_at: iso(130 * 60_000), ...over })]);
          c.setQueryData(DASH_KEYS.config, { modes: { dev: { max_run_minutes: 120 } } });
        }),
      )?.[0];
    const stamps = { max_run_minutes: 480 } as Run['stamps'];
    expect(label({ stamps })).toBe('time used: 130 of 480 min');
    expect(label({ stamps, control: { max_run_minutes: 200 } as Run['control'] })).toBe('time used: 130 of 200 min');
    expect(label({})).toBe('time used: 130 of 120 min');
  });

  it('a node with a problem shows it on the Nodes card (VM-608)', () => {
    const docker = {
      code: 'docker_unavailable',
      severity: 'error',
      title: 'Docker unavailable',
      message: 'The node cannot reach Docker',
      since: null,
      fix: null,
    } as const;
    const disk = { ...docker, code: 'disk_low', severity: 'warning', title: 'Disk almost full' } as const;
    const html = render((c) => c.setQueryData(DASH_KEYS.nodes, [pi5({ problems: [docker, disk] })]));
    expect(html).toContain('Docker unavailable');
    expect(html).toContain('+1 more');
    expect(html).toContain('color:var(--red)');
    const ok = render((c) => c.setQueryData(DASH_KEYS.nodes, [pi5()]));
    expect(ok).not.toContain('Docker unavailable');
  });

  it('renders KPIs, a live run card, needs-you, node meters and accounts', () => {
    const html = render((c) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(DASH_KEYS.runs, [run({}), run({ id: 'R0', status: 'succeeded' })]);
      c.setQueryData(DASH_KEYS.inbox, [item({ type: 'approval', title: 'Deploy v1.2 to prod' })]);
      c.setQueryData(DASH_KEYS.config, { cluster: { max_parallel_runs: 2 }, modes: { dev: { max_run_minutes: 120 } } });
      c.setQueryData(DASH_KEYS.doneToday, 4);
      c.setQueryData(DASH_KEYS.usage, {
        totals: { input: 100_000, output: 20_000, cache_read: 0, cache_write: 0, cost_usd: 1.5, unpriced: 0 },
      });
      c.setQueryData(DASH_KEYS.nodes, [
        {
          id: 'N1',
          name: 'pi5',
          status: 'ready',
          last_heartbeat: { at: iso(5000), cpu: 41, ram: { total_mb: 8192, free_mb: 4096 }, temperature: 62 },
          runs_resources: { active_runs: 1 },
          capacity: { max_runs: 3 },
        } as unknown as Node,
      ]);
      c.setQueryData(DASH_KEYS.accounts, [
        {
          id: 'A1',
          name: 'claude-max',
          provider: 'claude',
          priority: 0,
          state: 'ok',
          limited_until: null,
          usage_windows: {
            five_hour: {
              window_start: iso(3_600_000),
              input: 50_000,
              output: 10_000,
              cache_read: 0,
              cache_write: 0,
              cost_usd: 0.9,
              runs: 3,
            },
          },
        } as unknown as Account,
      ]);
    });
    expect(html).toContain('Tasks done today');
    // Slots = min(cluster cap 2, ready nodes' max_runs 3) — the same number as the Nodes summary (task 398).
    expect(html).toContain('1 of 2 slots');
    expect(html).toContain('120k');
    expect(html).toContain('Shop');
    expect(html).toContain('>dev<');
    expect(html).toContain('claude-opus-5-5');
    expect(html).toContain('Deploy v1.2 to prod');
    expect(html).toContain('pi5');
    expect(html).toContain('41%');
    expect(html).toContain('4.0/8 GB');
    expect(html).toContain('62°C');
    expect(html).toContain('claude-max');
    expect(html).toContain('aria-label="time used: 30 of 120 min"');
  });

  it('no ready node: the Runs KPI says so instead of "2/0" (task 416)', () => {
    const html = render((c) => {
      c.setQueryData(DASH_KEYS.runs, [run({}), run({ id: 'R2' })]);
      c.setQueryData(DASH_KEYS.config, { cluster: { max_parallel_runs: 2 } });
      c.setQueryData(DASH_KEYS.nodes, [
        {
          id: 'N1',
          name: 'pi5',
          status: 'unreachable',
          last_heartbeat: null,
          capacity: { max_runs: 3 },
        } as unknown as Node,
      ]);
    });
    // The number is the Live runs card's (VM-2748); the two runs sit on the offline node, named apart (VM-609). The
    // line wraps instead of being cut at 1280 px (VM-1817).
    expect(html).toMatch(/>Runs<\/div><div[^>]*>2<\/div>/);
    expect(html).toMatch(/line-clamp-2[^"]*"><span>no node ready · 2 on an offline node<\/span>/);
    expect(html).not.toContain('/0');
  });

  it('accounts card: limited until a future reset; ok once the reset passed (VM-452)', () => {
    const acc = (name: string, until: number) =>
      ({
        id: name,
        name,
        provider: 'claude',
        priority: 0,
        state: 'limited',
        limited_until: new Date(Date.now() + until).toISOString(),
        usage_windows: { five_hour: { window_start: null } },
      }) as unknown as Account;
    const html = render((c) => c.setQueryData(DASH_KEYS.accounts, [acc('still-limited', 3_600_000)]));
    expect(html).toContain('>limited<');
    expect(html).toContain('until ');
    const reset = render((c) => c.setQueryData(DASH_KEYS.accounts, [acc('reset-passed', -60_000)]));
    expect(reset).toContain('reset-passed');
    expect(reset).not.toContain('>limited<');
    expect(reset).not.toContain('until ');
  });

  it('empty states say what will appear', () => {
    const html = render((c) => {
      c.setQueryData(DASH_KEYS.runs, []);
      c.setQueryData(DASH_KEYS.inbox, []);
      c.setQueryData(DASH_KEYS.nodes, []);
      c.setQueryData(DASH_KEYS.accounts, []);
      c.setQueryData(needsMeKey, { items: [], count: 0, acceptable: 0 });
    });
    expect(html).toContain('Nothing running: no node has joined yet.');
    expect(html).toContain('Nothing waits for you.');
    expect(html).toContain('No node has joined yet. Its meters and runs show here.');
    expect(html).toContain('No provider account yet.');
    // VM-409: the empty Nodes and Accounts cards offer their one next action.
    expect(html).toMatch(/<button[^>]*>.*?Add node<\/button>/);
    expect(html).toMatch(/<button[^>]*>.*?Add account<\/button>/);
  });
});

describe('until the first run the checklist leads (VM-2817)', () => {
  it('the empty accounts and nodes cards leave their buttons to it; without it they keep them', () => {
    const html = (runAt: string | null) =>
      render((c) => {
        c.setQueryData(ME_KEY, { authenticated: true, first_run: { run_at: runAt } });
        c.setQueryData(DASH_KEYS.nodes, []);
        c.setQueryData(DASH_KEYS.accounts, []);
      });
    expect(html(null)).not.toMatch(/Add node<\/button>|Add account<\/button>/);
    expect(html(iso(0))).toMatch(/Add node<\/button>/);
    expect(html(iso(0))).toMatch(/Add account<\/button>/);
  });

  it('the machine step and the empty card say machine in simple mode, node in expert mode (VM-3046)', () => {
    const html = (runAt: string | null, nodes: Partial<Node>[]) =>
      renderBothModes(<DashboardPage />, {
        seed: (c) => {
          c.setQueryData(ME_KEY, { authenticated: true, first_run: { run_at: runAt } });
          c.setQueryData(DASH_KEYS.nodes, nodes);
          c.setQueryData(NODES_KEYS.list, nodes);
          c.setQueryData(['accounts', 'first-run'], []);
          c.setQueryData(PROJECTS_KEY, []);
        },
      });
    const offline: Partial<Node> = { id: 'N1', name: 'pi', status: 'unreachable', labels: {}, last_heartbeat: null };
    for (const none of [html(null, []), html(iso(0), [])]) {
      expect(none.simple).toMatch(/Add machine<\/button>/);
      expect(none.simple).not.toContain('Add node');
      expect(none.expert).toMatch(/Add node<\/button>/);
    }
    const down = html(null, [offline]);
    expect(down.simple).toMatch(/href="\/nodes"[^>]*>Open Machines</);
    expect(down.expert).toMatch(/href="\/nodes"[^>]*>Open Nodes</);
  });

  it('the tiles stay away while all are 0; a failed read is not a 0', () => {
    const zero = { value: 0, error: null };
    expect(nothingToCount([zero, zero])).toBe(true);
    expect(nothingToCount([zero, { value: undefined, error: null }])).toBe(true);
    expect(nothingToCount([zero, { value: 2, error: null }])).toBe(false);
    expect(nothingToCount([zero, { value: undefined, error: new Error('x') }])).toBe(false);
  });
});

describe('missing data is not a fact (VM-2086)', () => {
  const failed = (c: QueryClient, key: readonly unknown[]) =>
    c
      .getQueryCache()
      .build(c, { queryKey: key as unknown[] })
      .setState({ status: 'error', error: new Error('Permission denied.'), fetchStatus: 'idle' });
  const kpi = (html: string, label: string) => html.slice(html.indexOf(`>${label}</div>`)).slice(0, 400);

  it('a failed inbox or runs read is a dash with "not loaded", and the status is unknown', () => {
    const html = render((c) => {
      // A failed query would be optimistically "pending" again on mount: keep it failed for the static render.
      c.setDefaultOptions({ queries: { retryOnMount: false } });
      failed(c, DASH_KEYS.inbox);
      failed(c, needsMeKey);
      failed(c, DASH_KEYS.runs);
      c.setQueryData(DASH_KEYS.nodes, []);
    });
    expect(kpi(html, 'Needs you')).toMatch(/font-semibold">–<\/div>/);
    expect(kpi(html, 'Needs you')).toContain('not loaded: Permission denied.');
    expect(kpi(html, 'Runs')).toMatch(/font-semibold">–<\/div>/);
    expect(html).not.toContain('owner actions');
    expect(html).not.toContain('no node ready');
    expect(html).toContain('Status unknown');
    // The phone line: no "0 need you", no "0 running".
    expect(html).not.toMatch(/>0<\/b> need you/);
    expect(html).toMatch(/>–<\/b> need you/);
    expect(html).toMatch(/>–<\/b> live/);
  });

  it('a failed card names what failed with Retry; a page whose reads all failed says so once (VM-2738)', () => {
    const page = (keys: readonly (readonly unknown[])[], fill: (c: QueryClient) => void = () => {}) =>
      render((c) => {
        c.setDefaultOptions({ queries: { retryOnMount: false } });
        for (const k of keys) {
          failed(c, k);
          c.getQueryCache().find({ queryKey: k })!.setState({ errorUpdateCount: 1 });
        }
        fill(c);
      });
    const one = page([DASH_KEYS.runs], (c) => c.setQueryData(DASH_KEYS.nodes, []));
    expect(one).toContain('Could not load the live runs: Permission denied.');
    expect(one).not.toContain('Could not load the dashboard');
    const all = page([...Object.values(DASH_KEYS), needsMeKey]);
    expect(all).toContain('Could not load the dashboard: Permission denied.');
    expect(all).toMatch(/Could not load the dashboard.*?<div class="hidden">/s);
  });

  it('while loading: dashes and "loading…", no status strip either way', () => {
    const html = render(() => {});
    expect(kpi(html, 'Needs you')).toContain('loading…');
    expect(kpi(html, 'Runs')).toContain('loading…');
    expect(html).not.toContain('Status unknown');
    expect(html).not.toMatch(/>0<\/b> need you/);
  });

  it('loaded: the numbers as before', () => {
    const html = render((c) => {
      c.setQueryData(DASH_KEYS.inbox, [item({ urgency: 'urgent' }), item({ id: 'I2' })]);
      c.setQueryData(needsMeKey, { items: [], count: 2, acceptable: 0 });
      c.setQueryData(DASH_KEYS.runs, []);
    });
    expect(kpi(html, 'Needs you')).toMatch(/font-semibold">2<\/div>/);
    expect(html).toMatch(/>2<\/b> need you/);
    expect(html).not.toContain('not loaded');
  });

  // VM-2080: one meaning of 'needs you' — the Needs me queue's count (the sidebar badge's); FYI and stale inbox items
  // are not in it, nor in the card's list.
  it('counts what Needs me counts, not every open inbox item', () => {
    const html = render((c) => {
      c.setQueryData(DASH_KEYS.inbox, [
        item({ id: 'Q1', title: 'Real question' }),
        item({ id: 'S1', title: 'Stale question', stale_reason: 'its task is done' }),
        item({ id: 'D1', type: 'digest', title: 'Morning digest' }),
      ]);
      c.setQueryData(needsMeKey, { items: [], count: 3, acceptable: 0 });
      c.setQueryData(DASH_KEYS.runs, []);
    });
    expect(kpi(html, 'Needs you')).toMatch(/font-semibold">3<\/div>/);
    expect(kpi(html, 'Needs you')).toContain('owner actions');
    expect(html).toContain('Real question');
    expect(html).not.toContain('Stale question');
    expect(html).not.toContain('Morning digest');
    expect(html).toMatch(/href="\/needs-me"[^>]*>3 open/);
  });
});

describe('Needs you lists what waits in a chat (VM-2732)', () => {
  const request = {
    source: 'chat_request',
    id: 'C1',
    project: { id: 'P1', slug: 'shop', name: 'Shop', internal: false },
    kind: 'chat:questions',
    title: 'Which release first?',
    urgency: 'normal',
    blocking: false,
    created_at: iso(60_000),
    blocks: [{ type: 'session', id: 'R1', label: 'Chat', status: 'running', mode: 'chat' }],
  };
  const page = (inbox: InboxItem[], items: unknown[] | null) =>
    render((c) => {
      c.setQueryData(DASH_KEYS.inbox, inbox);
      if (items) c.setQueryData(needsMeKey, { items, count: items.length, acceptable: 0 });
    });

  it('the request alone, and beside inbox items', () => {
    const alone = page([], [request]);
    expect(alone).toContain('Which release first?');
    expect(alone).toContain('href="/projects/shop/chats/R1"');
    expect(alone).not.toContain('Nothing waits for you.');
    const both = page([item({ title: 'Which database?', created_at: iso(120_000) })], [request]);
    expect(both.indexOf('Which database?')).toBeGreaterThan(-1);
    expect(both.indexOf('Which release first?')).toBeGreaterThan(both.indexOf('Which database?'));
  });

  it('says that nothing waits only once the queue is known', () => {
    expect(page([], null)).not.toContain('Nothing waits for you.');
    expect(page([], [])).toContain('Nothing waits for you.');
  });
});

describe('Live runs empty text (VM-409)', () => {
  const sched = (over: Partial<SchedulerStatus> = {}): SchedulerStatus =>
    ({ enabled: true, setting: 'on', locked_by: null, reason: null, projects: [], ...over }) as SchedulerStatus;
  const node = { id: 'N1' } as Node;
  const account = { id: 'A1' } as Account;
  const project = (state: 'running' | 'ready' | 'idle' | 'waiting') =>
    ({ project_id: 'P1', slug: 'shop', state, reason: '' }) as SchedulerStatus['projects'][number];

  it('names the first real blocker: node, account, scheduler off/locked, no ready task', () => {
    expect(idleText([], [], sched({ setting: 'off' }))).toMatch(/no node has joined yet/);
    expect(idleText([node], [], sched({ setting: 'off' }))).toMatch(/no provider account yet/);
    expect(idleText([node], [account], sched({ setting: 'off', enabled: false }))).toBe(
      'Nothing running: the scheduler is off. Start runs with Run now on a project.',
    );
    expect(idleText([node], [account], sched({ locked_by: 'VIBEM_SCHEDULER_LOCK' }))).toMatch(
      /locked off by the environment \(VIBEM_SCHEDULER_LOCK\)/,
    );
    expect(idleText([node], [account], sched({ projects: [project('idle'), project('waiting')] }))).toMatch(
      /no project has a ready task/,
    );
    expect(idleText([node], [account], sched({ projects: [project('ready')] }))).toBe(
      'Nothing running. The scheduler starts runs when projects have ready tasks.',
    );
  });

  it('never claims the scheduler starts runs while it is off; unknown parts are skipped', () => {
    expect(idleText(undefined, undefined, sched({ setting: 'off' }))).not.toMatch(/scheduler starts/);
    expect(idleText(undefined, undefined, undefined)).toBe(
      'Nothing running. The scheduler starts runs when projects have ready tasks.',
    );
  });
});

describe('Runs KPI (task 432)', () => {
  it('counts work runs against the slots; controller and chat sessions are listed apart', () => {
    expect(
      runKpi([
        { mode: 'dev', status: 'running' },
        { mode: 'test', status: 'queued' },
        { mode: 'controller', status: 'running' },
        { mode: 'chat', status: 'running' },
        { mode: 'chat', status: 'starting' },
      ]),
    ).toEqual({ running: 1, waiting: 1, sessions: 2, unreachable: 0, cordoned: 0 });
    expect(runKpi([])).toEqual({ running: 0, waiting: 0, sessions: 0, unreachable: 0, cordoned: 0 });
  });
});

describe('Runs KPI copy (task 432)', () => {
  it('names live sessions briefly enough for the 1280 px KPI line', () => {
    expect(sessionsNote(0)).toBe('');
    expect(sessionsNote(1)).toBe(' · 1 session');
    expect(sessionsNote(3)).toBe(' · 3 sessions');
  });

  it('names the slots in use, then each kind of run outside them (VM-2748)', () => {
    const k = { running: 2, waiting: 0, sessions: 1, unreachable: 0, cordoned: 0 };
    expect(runsText(k, 3)).toBe('2 of 3 slots · 1 session');
    expect(runsText({ ...k, running: 3 }, 1)).toBe('1 of 1 slots · 2 over the limit · 1 session');
    expect(runsText({ ...k, running: 0, unreachable: 3 }, 0)).toBe('no node ready · 3 on an offline node · 1 session');
    expect(runsText({ ...k, waiting: 1, cordoned: 1 }, 4)).toBe(
      '2 of 4 slots · 1 starting or queued · 1 on a cordoned node · 1 session',
    );
    expect(runsText(k, undefined)).toBe('2 of – slots · 1 session');
    expect(runsText({ ...k, unreachable: 1 }, 3, true)).toBe('at most 3 at once · 1 on an offline machine');
  });
});

describe('Tasks done today (VM-2069)', () => {
  it('counts the done tasks of every project since midnight, all pages, from the tasks list', async () => {
    const calls: [string, string, string | undefined][] = [];
    const pages: Record<string, { items: { id: string }[]; next_cursor: string | null }[]> = {
      P1: [
        { items: [{ id: 'a' }, { id: 'b' }], next_cursor: 'c1' },
        { items: [{ id: 'c' }], next_cursor: null },
      ],
      P2: [{ items: [], next_cursor: null }],
      P3: [{ items: [{ id: 'd' }], next_cursor: null }],
    };
    const n = await countDoneSince(['P1', 'P2', 'P3'], '2026-12-15T00:00:00.000Z', async (id, since, cursor) => {
      calls.push([id, since, cursor]);
      return pages[id]![cursor ? 1 : 0]!;
    });
    expect(n).toBe(4);
    expect(calls).toContainEqual(['P1', '2026-12-15T00:00:00.000Z', 'c1']);
    expect(await countDoneSince([], 'x')).toBe(0);
  });
});

describe('Dashboard in both modes (VM-2204)', () => {
  const ready = { id: 'N1', name: 'pi5', status: 'ready' } as unknown as Node;
  it('the Nodes card shows in simple mode only with a problem or without nodes', () => {
    expect(nodesCardInSimple(undefined)).toBe(false);
    expect(nodesCardInSimple([])).toBe(true);
    expect(nodesCardInSimple([ready])).toBe(false);
    expect(nodesCardInSimple([ready, { ...ready, id: 'N2', status: 'unreachable' } as Node])).toBe(true);
  });

  it('simple mode: no Tokens tile, run id, meta row, provider slug, tokens · cost, meters or Nodes link', () => {
    const seed = (c: QueryClient) => {
      c.setQueryData(PROJECTS_KEY, [{ id: 'P1', slug: 'shop', name: 'Shop' }]);
      c.setQueryData(DASH_KEYS.runs, [run({ id: '01JRUNSIMPLE000000000000000' })]);
      c.setQueryData(DASH_KEYS.inbox, []);
      c.setQueryData(DASH_KEYS.config, { cluster: { max_parallel_runs: 2 }, modes: { dev: { max_run_minutes: 120 } } });
      c.setQueryData(DASH_KEYS.usage, {
        totals: { input: 100_000, output: 20_000, cache_read: 0, cache_write: 0, cost_usd: 1.5, unpriced: 0 },
      });
      c.setQueryData(DASH_KEYS.nodes, [
        {
          id: 'N1',
          name: 'pi5',
          status: 'unreachable',
          last_heartbeat: { at: iso(600_000), cpu: 41, ram: { total_mb: 8192, free_mb: 4096 }, temperature: 62 },
          capacity: { max_runs: 3 },
        } as unknown as Node,
      ]);
      c.setQueryData(DASH_KEYS.accounts, [
        {
          id: 'A1',
          name: 'claude-max',
          provider: 'claude',
          priority: 0,
          state: 'ok',
          limited_until: null,
          usage_windows: {
            five_hour: {
              window_start: iso(3_600_000),
              input: 50_000,
              output: 10_000,
              cache_read: 0,
              cache_write: 0,
              cost_usd: 0.9,
              runs: 3,
            },
          },
        } as unknown as Account,
      ]);
    };
    const { simple, expert } = renderBothModes(<DashboardPage />, { seed });
    for (const text of ['Tokens today', 'claude-opus-5-5', '>claude<', '60k tok', 'href="/nodes"', '41%', '>Nodes<'])
      expect(expert, text).toContain(text);
    for (const text of ['Tokens today', 'claude-opus-5-5', '>claude<', '60k tok', 'href="/nodes"', '41%', '>Nodes<'])
      expect(simple, text).not.toContain(text);
    expect(expert).toContain('Accounts · 5 h window');
    expect(simple).toContain('AI accounts · usage limit');
    expect(simple).toContain('aria-label="claude-max usage limit"');
    expect(simple).toContain('>Machines<');
    for (const html of [simple, expert]) {
      expect(html).toContain('Shop');
      expect(html).toContain('pi5');
      expect(html).toContain('claude-max');
    }
  });
});

describe('the cards appear together (VM-2739)', () => {
  /** Whether the cards are held back behind the grey rows. */
  const held = (html: string) => {
    const rows = html.includes('data-testid="dashboard-loading"');
    expect(html.includes('<div class="hidden">')).toBe(rows);
    return rows;
  };
  const answers: [readonly unknown[], unknown][] = [
    [DASH_KEYS.runs, []],
    [DASH_KEYS.inbox, []],
    [DASH_KEYS.nodes, []],
    [DASH_KEYS.accounts, []],
    [DASH_KEYS.config, {}],
    [needsMeKey, { items: [], count: 0 }],
    [SCHEDULER_KEY, { setting: 'on', locked_by: null, projects: [] }],
    [PROJECTS_KEY, []],
  ];

  it('grey rows while any read of the first screen is on its way, whichever it is', () => {
    expect(held(render(() => undefined))).toBe(true);
    for (const [missing] of answers)
      expect(
        held(render((c) => answers.forEach(([k, v]) => k !== missing && c.setQueryData(k, v)))),
        String(missing),
      ).toBe(true);
  });

  it('all cards at once when they answered, also on the way back to the page', () => {
    expect(held(render((c) => answers.forEach(([k, v]) => c.setQueryData(k, v))))).toBe(false);
  });
});
