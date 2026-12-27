// Activity screen (task 68): day-grouped feed, type tags, actors, contextual links, danger rows, empty state.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ActivityEvent } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { actorLabel } from '../ui/format.js';
import { PROJECTS_KEY, trashKey } from '../ui/projects.js';
import {
  ACTIVITY_GROUPS,
  ActivityFeed,
  ActivityPage,
  ActivityRow,
  linksOnlyFirstKey,
  SIMPLE_HIDDEN_DOMAINS,
  activityDomain,
  activityFilters,
  activityKey,
  activityLink,
  activityTone,
  activityWord,
  eventEntities,
  groupByDay,
  isDanger,
  type ActivityPages,
} from './ActivityPage.js';

const P = '01JPROJECT00000000000000000';
const DAY = 86_400_000;
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

function ev(over: Partial<ActivityEvent> & Pick<ActivityEvent, 'type' | 'summary'>): ActivityEvent {
  return {
    id: `01JEV${Math.random().toString(36).slice(2, 12).toUpperCase().padEnd(21, '0')}`,
    seq: 1,
    ts: iso(now),
    project_id: P,
    actor: 'owner',
    data: {},
    ...over,
  };
}

const pages = (...lists: ActivityEvent[][]): ActivityPages => ({
  pages: lists.map((items, i) => ({ items, next_cursor: i === lists.length - 1 ? 'c1' : null })),
  pageParams: lists.map((_, i) => (i === 0 ? undefined : `c${i}`)),
});

function render(node: ReactNode, client: QueryClient, location = '/activity') {
  client.setQueryData(PROJECTS_KEY, [{ id: P, slug: 'shop', name: 'Shop' }]);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>{node}</StaticRouter>
    </QueryClientProvider>,
  );
}

describe('activity screen (task 68)', () => {
  it('groups rows by day with type tags, project, actor and links; Load older follows the cursor', () => {
    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 100, types: [] }),
      pages([
        ev({ type: 'task.done', summary: 'Checkout flow done', task_id: '01JTASK0000000000000000000', ts: iso(now) }),
        ev({
          type: 'run.failed',
          summary: 'tests failed',
          run_id: '01JRUN00000000000000000000',
          actor: 'run:01JRUN00000000000000000000',
          ts: iso(now - 1000),
        }),
        ev({
          type: 'inbox.created',
          summary: 'Which payment provider?',
          actor: 'controller:shop',
          data: { id: '01JITEM0000000000000000000' },
          ts: iso(now - DAY),
        }),
      ]),
    );
    const html = render(<ActivityPage />, client);
    expect(html).toContain('Today');
    expect(html).toContain('Yesterday');
    expect(html.indexOf('Today')).toBeLessThan(html.indexOf('Yesterday'));
    // The type is a word, the raw name its tooltip (VM-2748).
    for (const t of ['task.done', 'run.failed', 'inbox.created']) expect(html).toContain(`title="${t}"`);
    for (const word of ['task', 'run', 'inbox']) expect(html).toContain(`>${word}</span>`);
    expect(html).toContain('Checkout flow done');
    expect(html).toContain('href="/projects/shop"');
    expect(html).toContain('>Shop<');
    expect(html).toContain('href="/projects/shop/board?task=01JTASK0000000000000000000"');
    expect(html).toContain('href="/projects/shop/runs/01JRUN00000000000000000000"');
    expect(html).toContain('href="/inbox?item=01JITEM0000000000000000000"');
    expect(html).toContain('run 01JRUN0000');
    expect(html).toContain('>controller<');
    expect(html).toContain('Load older');
    for (const g of ACTIVITY_GROUPS) expect(html).toContain(g.label.replace('&', '&amp;'));
    expect(html).toContain('All projects');
  });

  it('a failed "Load older" keeps the rows with the error and Retry below; a failed first load has Retry (VM-2547)', () => {
    const key = activityKey({ limit: 100, types: [] });
    const failed = (rows: ActivityPages | undefined) => {
      const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false, staleTime: Infinity } } });
      if (rows) client.setQueryData(key, rows);
      client
        .getQueryCache()
        .build(client, { queryKey: key })
        .setState({
          status: 'error',
          error: new Error('Boom.'),
          ...(rows ? { fetchMeta: { fetchMore: { direction: 'forward' } } } : {}),
        });
      return render(<ActivityPage />, client);
    };
    const older = failed(pages([ev({ type: 'task.done', summary: 'Checkout flow done' })]));
    expect(older.indexOf('Checkout flow done')).toBeGreaterThan(-1);
    expect(older.indexOf('Could not load older activity: Boom.')).toBeGreaterThan(older.indexOf('Checkout flow done'));
    expect(older).toContain('>Retry</button>');
    expect(older).not.toContain('>Load older</button>');
    expect(older).not.toContain('Could not refresh');

    const first = failed(undefined);
    expect(first).toContain('Could not load activity: Boom.');
    expect(first).toContain('>Retry</button>');
  });

  it('DANGER config rows are red; others are not', () => {
    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 100, types: [] }),
      pages([
        ev({ type: 'config.changed', summary: 'DANGER allow_approvals on (Shop)' }),
        ev({ type: 'config.changed', summary: 'runtime.max_parallel 2 → 3' }),
      ]),
    );
    const html = render(<ActivityPage />, client);
    expect(html.match(/data-danger="true"/g)).toHaveLength(1);
    expect(html).toMatch(/color:var\(--red\)[^>]*>DANGER allow_approvals/);
  });

  it('empty page says so; the compact feed shows a short note and no paging or project column', () => {
    const empty = new QueryClient();
    empty.setQueryData(activityKey({ limit: 100, types: [] }), pages([]));
    expect(render(<ActivityPage />, empty)).toContain('No activity yet');
    // A filter that matches nothing says so and offers to clear it (task 401).
    const filtered = render(<ActivityFeed limit={100} types={[]} onClearFilters={() => {}} />, empty);
    expect(filtered).toContain('No activity matches these filters');
    expect(filtered).toContain('Clear filters');
    expect(filtered).not.toContain('No activity yet');

    const compact = new QueryClient();
    compact.setQueryData(
      activityKey({ projectId: P, limit: 8 }),
      pages([ev({ type: 'task.created', summary: 'New task' })]),
    );
    const html = render(<ActivityFeed projectId={P} compact />, compact);
    expect(html).toContain('New task');
    expect(html).not.toContain('Load older');
    expect(html).not.toContain('href="/projects/shop"');
  });

  it('pipelines and integrations: chips, colours, links and a readable actor (VM-1239)', () => {
    expect(ACTIVITY_GROUPS.find((g) => g.id === 'pipeline')).toMatchObject({
      label: 'Deployments',
      types: ['pipeline'],
    });
    expect(ACTIVITY_GROUPS.find((g) => g.id === 'integration')?.types).toEqual(['integration', 'git_provider']);
    expect(activityDomain('pipeline.failed')).toBe('pipeline');
    expect(activityDomain('integration.health')).toBe('integration');

    const base = { summary: 'x', data: {} };
    expect(activityTone({ ...base, type: 'pipeline.failed' })).toBe('red');
    expect(activityTone({ ...base, type: 'pipeline.succeeded' })).toBe('green');
    expect(activityTone({ ...base, type: 'pipeline.started' })).toBe('tx2');
    expect(activityTone({ ...base, type: 'job.finished', data: { job: { status: 'failed' } } })).toBe('red');
    expect(activityTone({ ...base, type: 'job.finished', data: { job: { status: 'cancelled' } } })).toBe('tx3');
    expect(activityTone({ ...base, type: 'job.finished', data: { job: { status: 'succeeded' } } })).toBe('green');
    const partial = { status: 'succeeded', result: { failed: [{ name: 'x', error: 'in use' }] } };
    expect(activityTone({ ...base, type: 'job.finished', data: { job: partial } })).toBe('yellow');
    expect(activityTone({ ...base, type: 'integration.health', data: { state: 'failing' } })).toBe('red');
    expect(activityTone({ ...base, type: 'integration.health', data: { state: 'ok' } })).toBe('green');

    const run = { type: 'pipeline.failed', data: { id: 'R1', pipeline: 'deploy-web' } };
    expect(activityLink({ ...run, project_id: P }, 'shop')).toEqual({
      href: '/projects/shop/automation/pipelines/deploy-web/runs/R1',
      label: 'pipeline run',
    });
    expect(activityLink({ ...run, project_id: null })).toEqual({
      href: '/pipelines/deploy-web/runs/R1',
      label: 'pipeline run',
    });
    // A project's pipeline whose project is not known yet gets no (wrong, global) link.
    expect(activityLink({ ...run, project_id: P })).toBeNull();
    expect(activityLink({ type: 'integration.health', data: { kinds: ['notify'] } })).toEqual({
      href: '/integrations/notifications',
      label: 'integration',
    });
    expect(activityLink({ type: 'integration.deleted', data: { kinds: ['git'] } })).toBeNull();
    expect(actorLabel('pipeline:01M99JAQDR21XYDRW95RV20FJZ')).toBe('pipeline');

    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 100, types: [] }),
      pages([ev({ ...run, summary: 'pipeline deploy-web failed' })]),
    );
    const html = render(<ActivityPage />, client);
    expect(html).toContain('>Deployments<');
    expect(html).toContain('>Integrations<');
    expect(html).toContain('href="/projects/shop/automation/pipelines/deploy-web/runs/R1"');
  });

  it('helpers: domain, tone, link, danger, day groups, keys', () => {
    expect(activityDomain('task.done')).toBe('task');
    expect(activityDomain('milestone.done')).toBe('task');
    expect(activityDomain('prompt.changed')).toBe('config');
    expect(activityDomain('node.status')).toBe('node');
    expect(activityDomain('weird')).toBe('other');

    const base = { summary: 'x', data: {} };
    expect(activityTone({ ...base, type: 'task.done' })).toBe('blue');
    expect(activityTone({ ...base, type: 'run.started' })).toBe('teal');
    expect(activityTone({ ...base, type: 'run.failed' })).toBe('red');
    expect(activityTone({ ...base, type: 'run.ended', data: { run: { status: 'failed' } } })).toBe('red');
    expect(activityTone({ ...base, type: 'run.ended', data: { status: 'succeeded' } })).toBe('teal');
    expect(activityTone({ ...base, type: 'inbox.created' })).toBe('ac');
    expect(activityTone({ ...base, type: 'config.changed' })).toBe('yellow');
    expect(activityTone({ type: 'config.changed', summary: 'DANGER x', data: {} })).toBe('red');
    expect(activityTone({ ...base, type: 'node.status' })).toBe('gray');
    expect(isDanger({ type: 'task.done', summary: 'DANGER' })).toBe(false);

    expect(activityLink({ type: 'inbox.answered', data: { item_id: 'I1' } })).toEqual({
      href: '/inbox?item=I1',
      label: 'open',
    });
    expect(activityLink({ type: 'run.ended', data: {}, run_id: 'R1' })).toBeNull();
    expect(activityLink({ type: 'run.ended', data: {}, run_id: 'R1', task_id: 'T1' }, 'shop')?.href).toBe(
      '/projects/shop/runs/R1',
    );
    expect(activityLink({ type: 'task.updated', data: {}, task_id: 'T1' }, 'shop')?.href).toBe(
      '/projects/shop/board?task=T1',
    );
    // Config rows link to History with "undo" on the right entity (VM-381).
    expect(activityLink({ type: 'config.changed', data: { layer: 'global', paths: ['a'] } })).toEqual({
      href: '/activity/history',
      label: 'undo',
    });
    expect(activityLink({ type: 'config.changed', data: { reverted: true } })).toEqual({
      href: '/activity/history',
      label: 'undo',
    });
    expect(activityLink({ type: 'config.changed', data: { layer: 'project' } }, 'my shop')).toEqual({
      href: '/activity/history?entity=project&project=my%20shop',
      label: 'undo',
    });
    expect(activityLink({ type: 'config.changed', data: { layer: 'project' } })).toBeNull();
    // Jobs, nodes, milestones and projects (VM-381 round 2).
    expect(activityLink({ type: 'job.finished', data: { job: { id: 'J1' } } }, 'shop')).toEqual({
      href: '/activity/jobs?job=J1',
      label: 'job',
    });
    expect(activityLink({ type: 'job.updated', data: {} })).toBeNull();
    expect(activityLink({ type: 'node.status', data: {}, node_id: 'N1' })).toEqual({
      href: '/nodes/N1',
      label: 'node',
    });
    expect(activityLink({ type: 'node.status', data: { node_id: 'N2' } })?.href).toBe('/nodes/N2');
    expect(activityLink({ type: 'node.removed', data: {}, node_id: 'N1' })).toBeNull();
    expect(activityLink({ type: 'milestone.done', data: { id: 'M1', key: 'M1' } }, 'shop')).toEqual({
      href: '/projects/shop/board?view=milestones&m=M1',
      label: 'milestone',
    });
    expect(activityLink({ type: 'milestone.created', data: { milestone: { id: 'M2' } } }, 'shop')?.href).toBe(
      '/projects/shop/board?view=milestones&m=M2',
    );
    expect(activityLink({ type: 'milestone.deleted', data: { id: 'M1' } }, 'shop')).toBeNull();
    expect(activityLink({ type: 'project.created', data: {} }, 'shop')).toEqual({
      href: '/projects/shop',
      label: 'project',
    });
    expect(activityLink({ type: 'project.purged', data: {} }, 'shop')).toBeNull();
    // The global controller's runs live in the internal project and open on /controller (task 419).
    expect(activityLink({ type: 'run.ended', data: {}, run_id: 'R1' }, 'global-controller', true)).toEqual({
      href: '/controller',
      label: 'controller',
    });
    // Project controller sessions and chats open where they are talked to (task 435).
    expect(activityLink({ type: 'run.input', data: { run: { mode: 'controller' } }, run_id: 'R2' }, 'shop')).toEqual({
      href: '/projects/shop/controller',
      label: 'controller',
    });
    expect(activityLink({ type: 'run.input', data: { mode: 'chat' }, run_id: 'R3' }, 'shop')).toEqual({
      href: '/projects/shop/chats/R3',
      label: 'chat',
    });

    const g = groupByDay([{ ts: iso(now) }, { ts: iso(now - 10) }, { ts: iso(now - 2 * DAY) }], now);
    expect(g.map((x) => [x.day, x.items.length])).toEqual([
      ['Today', 2],
      [expect.any(String), 1],
    ]);

    expect(activityKey({ limit: 8 })[0]).toBe('activity');
    expect(activityKey({ projectId: P, types: ['task', 'run'], limit: 8 })).toEqual([
      'activity',
      'feed',
      { project: P, type: 'task,run', actor: '', since: '', limit: 8 },
    ]);
  });
});

describe('activity filters (task 385)', () => {
  it('turns a range into a minute-rounded since', async () => {
    const { rangeSince } = await import('./ActivityPage.js');
    const now = Date.parse('2026-11-27T10:30:42.000Z');
    expect(rangeSince('', now)).toBeUndefined();
    expect(rangeSince('1h', now)).toBe('2026-11-27T09:30:00.000Z');
    expect(rangeSince('7d', now)).toBe('2026-11-20T10:30:00.000Z');
  });
});

describe('activity filters in the address (VM-2545)', () => {
  it('reads them; a value the page has not is any', () => {
    const of = (q: string) => activityFilters(new URLSearchParams(q));
    expect(of('')).toEqual({ type: 'all', project: '', actor: '', range: '' });
    expect(of('type=task&project=shop&actor=owner&range=7d')).toEqual({
      type: 'task',
      project: 'shop',
      actor: 'owner',
      range: '7d',
    });
    expect(of('type=nope&actor=nope&range=nope')).toEqual({ type: 'all', project: '', actor: '', range: '' });
  });

  it('a page opened with filters shows them set and asks for those rows', () => {
    const client = new QueryClient();
    const types = ACTIVITY_GROUPS.find((g) => g.id === 'task')!.types;
    client.setQueryData(
      activityKey({ projectId: 'shop', types, actor: 'owner', limit: 100 }),
      pages([ev({ type: 'task.updated', summary: 'task filtered in' })]),
    );
    const html = render(<ActivityPage />, client, '/activity?type=task&project=shop&actor=owner');
    expect(html).toContain('task filtered in');
    expect(html).toContain('Clear filters');
    expect(html).toMatch(/<option value="shop" selected="">Shop</);
    expect(html).toMatch(/<option value="owner" selected="">Owner</);
    // A project the list has not is named, not shown as "All projects".
    expect(render(<ActivityPage />, new QueryClient(), '/activity?project=gone')).toMatch(
      /<option value="gone" selected="">gone</,
    );
  });
});

describe('summaries show short ids and readable failures (VM-1243)', () => {
  it('a chat request id and an integration id are short and mono, the full id in the title', () => {
    const client = new QueryClient();
    const req = '01M99NC3DDKRNXR716W4TCQVAC';
    const integ = '01M99NC4HZ5BYGQ9JX2V7KXF1M';
    client.setQueryData(
      activityKey({ limit: 100, types: [] }),
      pages([
        ev({ type: 'chat_request.cancelled', summary: `chat request ${req} cancelled: dismissed by the owner` }),
        ev({ type: 'secret.created', summary: `secret PLANE_TOKEN created for integration:${integ}` }),
      ]),
    );
    const html = render(<ActivityPage />, client);
    expect(html).not.toMatch(new RegExp(`>[^<]*${req}`));
    expect(html).not.toMatch(new RegExp(`>[^<]*${integ}`));
    expect(html).toContain(`chat request <span class="font-mono text-[0.92em]" title="${req}">w4tcqvac</span>`);
    expect(html).toContain(`created for integration <span class="font-mono text-[0.92em]" title="${integ}">`);
    expect(html).not.toContain('integration:');
  });
});

describe('rows about something that is gone (VM-2546)', () => {
  it('have no link: a deleted task, run or milestone and an unknown node', () => {
    const task = { type: 'task.created', data: {}, task_id: 'T1' };
    expect(activityLink(task, 'shop')?.label).toBe('task');
    expect(activityLink({ ...task, gone: ['task'] }, 'shop')).toBeNull();
    expect(activityLink({ ...task, type: 'task.deleted' }, 'shop')).toBeNull();
    expect(activityLink({ type: 'run.ended', data: {}, run_id: 'R1', gone: ['run'] }, 'shop')).toBeNull();
    const milestone = { type: 'milestone.updated', data: { id: 'M1' } };
    expect(activityLink({ ...milestone, gone: ['milestone'] }, 'shop')).toBeNull();
    // A run outlives its task: the row still opens the run.
    expect(
      activityLink({ type: 'run.ended', data: {}, run_id: 'R1', task_id: 'T1', gone: ['task'] }, 'shop')?.label,
    ).toBe('run');
    const node = { type: 'node.joined', data: {}, node_id: 'N1' };
    expect(activityLink(node, undefined, false, new Set(['N2']))).toBeNull();
    expect(activityLink(node, undefined, false, new Set(['N1']))?.href).toBe('/nodes/N1');
  });

  it('name their project, in the trash or deleted; only events without one are global', () => {
    const client = new QueryClient();
    client.setQueryData([...PROJECTS_KEY, 'with-internal'], [{ id: P, slug: 'shop', name: 'Shop' }]);
    client.setQueryData(trashKey, [{ id: 'P-TRASH', slug: 'hunt', name: 'Hunt Gone' }]);
    const html = (project_id: string | null) => {
      client.setQueryData(
        activityKey({ limit: 100 }),
        pages([ev({ type: 'task.created', summary: 'made', project_id })]),
      );
      return render(<ActivityFeed />, client);
    };
    expect(html('P-TRASH')).toMatch(/<span title="Hunt Gone"[^>]*>Hunt Gone<\/span>/);
    expect(html('P-TRASH')).not.toContain('global');
    expect(html('P-PURGED')).toContain('>deleted project</span>');
    expect(html(null)).toMatch(/>global<\/span>/);
    expect(html(P)).toContain('href="/projects/shop"');
  });
});

describe('entity values link (VM-2161)', () => {
  const RUN = '01JRXN00000000000000000000';
  const NODE = '01JN0DE0000000000000000000';
  const JOB = '01JJ0B0000000000000000000A';

  it('maps the event ids to their entities; a removed or unknown node is not a link', () => {
    const shop = { slug: 'shop' };
    const e = eventEntities(
      { type: 'run.started', project_id: P, run_id: RUN, task_id: null, node_id: NODE, data: { account_id: 'A1' } },
      shop,
      new Set([NODE]),
    );
    expect(e.get(RUN)).toEqual({ to: { kind: 'run', project: 'shop', id: RUN, mode: undefined }, exists: true });
    expect(e.get(NODE)).toEqual({ to: { kind: 'node', id: NODE }, exists: true });
    expect(e.get('A1')?.to).toEqual({ kind: 'account', id: 'A1' });
    expect(e.get(P)?.to).toEqual({ kind: 'project', slug: 'shop', internal: undefined });
    const removed = eventEntities({ type: 'node.removed', project_id: null, data: {}, node_id: NODE }, undefined);
    expect(removed.get(NODE)?.exists).toBe(false);
    expect(
      eventEntities({ type: 'node.joined', project_id: null, data: { node_id: NODE } }, undefined, new Set()).get(NODE)
        ?.exists,
    ).toBe(false);
    const job = eventEntities({ type: 'job.failed', project_id: null, data: { job: { id: JOB } } }, undefined);
    expect(job.get(JOB)?.to).toEqual({ kind: 'job', id: JOB });
    // A run of the internal project is the Controller's.
    const internal = eventEntities(
      { type: 'run.started', project_id: P, run_id: RUN, data: {} },
      { slug: 'gc', internal: true },
    );
    expect(internal.get(RUN)?.to).toEqual({ kind: 'project', slug: 'gc', internal: true });
  });

  it('the row links its project, its run actor and the ids in its summary', () => {
    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 100, types: [] }),
      pages([
        ev({
          type: 'run.ended',
          summary: `run ${RUN} ended on node ${NODE}`,
          run_id: RUN,
          node_id: NODE,
          actor: `run:${RUN}`,
        }),
        ev({ type: 'chat_request.cancelled', summary: 'chat request 01M99NC3DDKRNXR716W4TCQVAC cancelled' }),
      ]),
    );
    const html = render(<ActivityPage />, client);
    expect(html).toMatch(/<a (?=[^>]*href="\/projects\/shop")(?=[^>]*data-entity="project")[^>]*>Shop<\/a>/);
    expect(html).toMatch(
      new RegExp(`<a (?=[^>]*href="/projects/shop/runs/${RUN}")(?=[^>]*title="run:${RUN}")[^>]*>run 01JRXN0000</a>`),
    );
    expect(html).toMatch(
      new RegExp(`<a (?=[^>]*href="/projects/shop/runs/${RUN}")(?=[^>]*title="${RUN}")[^>]*>00000000</a>`),
    );
    expect(html).toMatch(new RegExp(`<a (?=[^>]*href="/nodes/${NODE}")(?=[^>]*title="${NODE}")`));
    // An id that is none of the event's entities stays text.
    expect(html).toContain('<span class="font-mono text-[0.92em]" title="01M99NC3DDKRNXR716W4TCQVAC">w4tcqvac</span>');
  });
});

describe('Recent activity in simple mode (VM-2204)', () => {
  it('asks the master for its rows without the system domains; the expert feed asks for all (VM-2505)', () => {
    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 8, without: SIMPLE_HIDDEN_DOMAINS }),
      pages([ev({ type: 'milestone.done', summary: 'M1 finished' })]),
    );
    client.setQueryData(activityKey({ limit: 8 }), pages([ev({ type: 'config.changed', summary: 'mode switched' })]));
    const simple = render(<ActivityFeed compact simple />, client);
    expect(simple).toContain('M1 finished');
    expect(simple).not.toContain('mode switched');
    expect(render(<ActivityFeed compact />, client)).toContain('mode switched');
  });

  it('the Dashboard feed asks the master to leave backups out, in a feed of its own (VM-2817)', () => {
    const client = new QueryClient();
    client.setQueryData(
      activityKey({ limit: 8 }),
      pages([ev({ type: 'job.finished', summary: 'job backup succeeded' })]),
    );
    client.setQueryData(
      activityKey({ limit: 8, withoutJobs: ['backup'] }),
      pages([ev({ type: 'milestone.done', summary: 'M1 finished' })]),
    );
    const html = render(<ActivityFeed compact withoutJobs={['backup']} />, client);
    expect(html).toContain('M1 finished');
    expect(html).not.toContain('job backup');
  });

  it('a row: no type chip and no actor in simple mode; the sentence and its link stay', () => {
    const e = ev({ type: 'task.created', summary: 'Task SHO-1 created', actor: 'admin:local' });
    const html = (simple: boolean) =>
      renderToString(
        <StaticRouter location="/">
          <ul>
            <ActivityRow ev={e} simple={simple} />
          </ul>
        </StaticRouter>,
      );
    expect(html(false)).toContain('>task</span>');
    expect(html(false)).toContain('title="task.created"');
    expect(html(false)).toContain('admin:local');
    expect(html(true)).not.toContain('>task</span>');
    expect(html(true)).not.toContain('title="task.created"');
    expect(html(true)).not.toContain('admin:local');
    for (const h of [html(true), html(false)]) expect(h).toContain('created');
  });
});

describe('phones: a link in the summary stays clear of the links around it (VM-3043)', () => {
  it('knows a summary whose only link is the key it starts with', () => {
    expect(linksOnlyFirstKey('SHO-4 created: a title')).toBe(true);
    expect(linksOnlyFirstKey('Task SHO-4 created')).toBe(false);
    expect(linksOnlyFirstKey('SHO-4 duplicates SHO-3')).toBe(false);
    expect(linksOnlyFirstKey('KB-1 taken by 01JSEED0000000000000000001')).toBe(false);
  });

  it('gives room only where another link is above or below', () => {
    const row = (summary: string) =>
      renderToString(
        <StaticRouter location="/">
          <ActivityRow
            ev={ev({ type: 'task.created', summary, actor: 'owner', task_id: 'T1' })}
            project={{ id: 'P1', slug: 'shop', name: 'Shop' } as never}
          />
        </StaticRouter>,
      );
    expect(row('Task SHO-4 created')).toMatch(/mt-\[22px\].*mb-\[22px\]/);
    expect(row('SHO-4 created')).not.toMatch(/m[tb]-\[22px\]/);
  });
});

describe('the row says the type as a word and leaves out the usual actors (VM-2748)', () => {
  it('maps raw types to words; owner and system stay in the tooltip of the time', () => {
    expect(
      ['preferences.changed', 'config.changed', 'integration.health', 'chat_request.done'].map(activityWord),
    ).toEqual(['settings', 'settings', 'integration', 'chat']);
    const row = (actor: string) =>
      renderToString(
        <StaticRouter location="/">
          <ul>
            <ActivityRow ev={ev({ type: 'job.finished', summary: 'done', actor })} />
          </ul>
        </StaticRouter>,
      );
    for (const actor of ['owner', 'system']) {
      expect(row(actor)).not.toContain(`>${actor}<`);
      expect(row(actor)).toContain(` · ${actor}"`);
    }
    expect(row('controller:shop')).toContain('>controller<');
  });
});
