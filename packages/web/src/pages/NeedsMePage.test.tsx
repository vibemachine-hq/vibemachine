// 'Needs me' page states (VM-2087): the summary names a failed read and the error offers Retry.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { InboxItem, NeedsMeItem } from '@vibem/shared';
import { projectKey } from '../ui/projects.js';
import { renderBothModes } from '../ui/renderModes.js';
import { Pills } from './inbox/ItemCard.js';
import { needsMeKey } from './needs-me/model.js';
import { NeedsMeCard, NeedsMePage } from './NeedsMePage.js';

function render(fill: (c: QueryClient) => void, location = '/needs-me') {
  const client = new QueryClient();
  fill(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={location}>
        <NeedsMePage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

const inbox = (over: Record<string, unknown>) => ({
  id: '01MA3JA8ZSWYMCMSPYTW3WH1H1',
  version: 1,
  project_id: '01MA3JA8ZSWYMCMSPYTW3WH1G2',
  type: 'question',
  title: 'Which DB?',
  context: '',
  options: [
    { key: 'a', label: 'Postgres' },
    { key: 'b', label: 'SQLite' },
  ],
  default_option: 'a',
  recommended_option: 'a',
  urgency: 'normal',
  blocking: true,
  task_ids: [],
  run_id: null,
  gate: null,
  status: 'open',
  auto_resolve_after: null,
  auto_resolve_at: null,
  answer: null,
  thread: [],
  created_by: 'owner',
  created_at: '2026-12-18T00:00:00.000Z',
  ...over,
});

describe('NeedsMePage (VM-2087)', () => {
  it('says Loading… while the queue loads', () => {
    expect(render(() => {})).toContain('data-testid="needs-me-summary">Loading…<');
  });

  it('a failed read names the failure in the summary, not Loading…, and offers Retry', () => {
    const html = render((c) => {
      // An errored query stays errored on mount (the page's own Retry asks again).
      c.setQueryDefaults(needsMeKey, { retryOnMount: false });
      c.getQueryCache()
        .build(c, { queryKey: needsMeKey })
        .setState({ status: 'error', error: new Error('Permission denied.'), fetchStatus: 'idle' });
    });
    expect(html).toContain('data-testid="needs-me-summary">Could not load what needs you<');
    expect(html).toContain('Could not load what needs you: Permission denied.');
    expect(html).toContain('>Retry</button>');
  });

  it('links the project of each card; the internal one opens /controller, a global item stays text (VM-2160)', () => {
    const card = (id: string, project: { id: string; slug: string; name: string; internal: boolean } | null) => ({
      source: 'inbox',
      id,
      project,
      kind: 'question',
      title: `Item ${id}`,
      urgency: 'normal',
      blocking: false,
      created_at: '2026-12-18T00:00:00.000Z',
      blocks: [],
      recommended: null,
      accept: false,
      accept_skip: null,
      inbox: inbox({ id, title: `Item ${id}` }),
    });
    const html = render((c) =>
      c.setQueryData(needsMeKey, {
        count: 3,
        items: [
          card('01MA3JA8ZSWYMCMSPYTW3WH1G1', {
            id: '01MA3JA8ZSWYMCMSPYTW3WH1G2',
            slug: 'shop',
            name: 'Shop',
            internal: false,
          }),
          card('01MA3JA8ZSWYMCMSPYTW3WH1G3', {
            id: '01MA3JA8ZSWYMCMSPYTW3WH1G4',
            slug: 'global-controller',
            name: 'Controller',
            internal: true,
          }),
          card('01MA3JA8ZSWYMCMSPYTW3WH1G5', null),
        ],
      }),
    );
    expect(html).toMatch(/<a [^>]*data-entity="project" href="\/projects\/shop"[^>]*>Shop<\/a>/);
    expect(html).toMatch(/<a [^>]*data-entity="project" href="\/controller"[^>]*>Controller<\/a>/);
    expect(html).toContain('title="Global">Global</span>');
  });
});

describe('NeedsMePage filters with nothing left (VM-2670)', () => {
  const item = (id: string, slug: string | null, kind = 'question') => ({
    source: 'inbox',
    id,
    project: slug ? { id: `p-${slug}`, slug, name: slug === 'shop' ? 'Shop' : 'Blog', internal: false } : null,
    kind,
    title: `Item ${id}`,
    urgency: 'normal',
    blocking: false,
    created_at: '2026-12-18T00:00:00.000Z',
    blocks: [],
    recommended: null,
    accept: false,
    accept_skip: null,
    inbox: inbox({ id, title: `Item ${id}` }),
  });
  const page = (location: string, items: unknown[], fill?: (c: QueryClient) => void) =>
    render((c) => {
      c.setQueryData(needsMeKey, { count: items.length, items });
      fill?.(c);
    }, location);

  it('a project without items keeps its name in the filter, says so and offers every project', () => {
    const html = page('/needs-me?project=shop', [item('1', 'blog'), item('2', null)], (c) =>
      c.setQueryData(projectKey('shop'), { slug: 'shop', name: 'Shop' }),
    );
    expect(html).toMatch(/<option value="shop" selected="">Shop<\/option>/);
    expect(html).toContain('Nothing waits in Shop');
    expect(html.replace(/<!-- -->/g, '')).toContain('Elsewhere 2 owner actions still wait.');
    expect(html).toContain('Show every project</button>');
    expect(html).not.toContain('data-testid="needs-me-item"');
  });

  it('the global filter without items says so', () => {
    const html = page('/needs-me?project=global', [item('1', 'blog')]);
    expect(html).toMatch(/<option value="global" selected="">Global<\/option>/);
    expect(html).toContain('Nothing waits in Global');
  });

  it('a kind without items keeps its chip, says so and offers every kind', () => {
    const html = page('/needs-me?show=health', [item('1', 'blog')]);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Health/);
    expect(html).toContain('Nothing waits under Health');
    expect(html).toContain('Show every kind</button>');
  });

  it('shows no filter message while items are shown or the whole queue is empty', () => {
    expect(page('/needs-me?project=blog', [item('1', 'blog')])).not.toContain('Nothing waits');
    const empty = page('/needs-me?project=shop', []);
    expect(empty).toContain('Nothing needs you');
    expect(empty).not.toContain('Nothing waits in');
  });
});

describe('NeedsMeCard in both modes (VM-2202)', () => {
  const card = (over: Record<string, unknown>) =>
    ({
      source: 'inbox',
      id: '01MA3JA8ZSWYMCMSPYTW3WH1H1',
      project: { id: '01MA3JA8ZSWYMCMSPYTW3WH1G2', slug: 'shop', name: 'Shop', internal: false },
      kind: 'question',
      title: 'Which DB?',
      urgency: 'normal',
      blocking: true,
      created_at: '2026-12-18T00:00:00.000Z',
      blocks: [{ type: 'task', id: 't1', label: 'SHO-1 Checkout', status: 'in_progress' }],
      recommended: { key: 'a', label: 'Postgres' },
      accept: true,
      accept_skip: null,
      inbox: inbox({}),
      ...over,
    }) as unknown as NeedsMeItem;

  it('a question: the ★ on the option is the only word on the recommendation; "Blocks" reads "Holds up"', () => {
    const { simple, expert } = renderBothModes(<NeedsMeCard item={card({})} onDone={() => {}} />);
    expect(expert).toContain('>Blocks</span>');
    expect(simple).not.toContain('>Blocks<');
    expect(simple).toContain('>Holds up</span>');
    for (const html of [simple, expert]) {
      expect(html.match(/Recommended</g)).toHaveLength(1);
      expect(html).not.toContain('not in Accept all');
      expect(html).toMatch(/<a [^>]*href="\/projects\/shop\/tasks\/SHO-1"|SHO-1 Checkout \(in progress\)/);
      expect(html).toContain('data-answer-key="a"');
      expect(html).toContain('aria-label="Open Which DB?"');
    }
  });

  it('a health item: "Blocks node …" is expert only; one way to the Inbox, Got it stays (VM-2767)', () => {
    const health = card({
      kind: 'health',
      title: 'Node pi5 is offline',
      recommended: null,
      blocks: [{ type: 'node', id: 'n1', label: 'node pi5', status: null }],
      inbox: inbox({ type: 'health', options: [], default_option: null, recommended_option: null, gate: 'deploy' }),
    });
    const { simple, expert } = renderBothModes(<NeedsMeCard item={health} onDone={() => {}} />);
    expect(expert).toContain('node pi5');
    expect(simple).not.toContain('needs-me-blocks');
    expect(simple).not.toContain('deploy');
    for (const html of [simple, expert]) {
      expect(html).toContain('>Got it</button>');
      expect(html).not.toContain('Open in Inbox');
      expect(html.match(/>Open<\/a>/g)).toHaveLength(1);
    }
  });

  it('says "not in Accept all" only where the page offers it and skips the item (VM-2767)', () => {
    const skipped = card({ accept: false, accept_skip: 'blocked items are answered one by one' });
    const html = (item: NeedsMeItem, acceptAll: boolean) =>
      renderBothModes(<NeedsMeCard item={item} acceptAll={acceptAll} onDone={() => {}} />).expert;
    expect(html(skipped, true)).toContain('not in Accept all');
    expect(html(skipped, false)).not.toContain('not in Accept all');
    expect(html(card({}), true)).not.toContain('not in Accept all');
  });

  it("draws an inbox item with the Inbox's pills and Show details beside Add note (VM-2767)", () => {
    const item = inbox({ type: 'blocked', urgency: 'urgent', context: 'Why it waits' }) as unknown as InboxItem;
    const { expert } = renderBothModes(
      <NeedsMeCard item={card({ kind: 'blocked', urgency: 'urgent', inbox: item })} onDone={() => {}} />,
    );
    const pills = renderBothModes(<Pills item={item} />).expert;
    // The type, urgent and blocking pills are the Inbox's, in its order.
    expect(expert).toContain(pills.slice(pills.indexOf('<span'), pills.indexOf('>blocking<')));
    expect(expert).toMatch(/Add note<\/button><button [^>]*aria-expanded="false"[^>]*>Show details<\/button>/);
  });

  it('a chat request: its window has no frame of its own and no Blocks line (VM-2767)', () => {
    const request = {
      id: '01MA3JA8ZSWYMCMSPYTW3WH1R1',
      run_id: '01MA3JA8ZSWYMCMSPYTW3WH1R2',
      kind: 'text',
      state: 'pending',
      spec: { title: 'Which region?' },
      created_by: 'controller:x',
      created_at: '2026-12-18T00:00:00.000Z',
    };
    const { expert } = renderBothModes(
      <NeedsMeCard
        item={card({
          source: 'chat_request',
          kind: 'chat:text',
          title: 'Which region?',
          inbox: undefined,
          request,
          blocks: [{ type: 'session', id: 's1', label: 'Controller chat', status: null, mode: 'controller' }],
        })}
        onDone={() => {}}
      />,
    );
    expect(expert).toContain('chat question</span>');
    expect(expert).toContain('Request from the controller');
    expect(expert).not.toContain('max-w-[72ch]');
    expect(expert).not.toContain('needs-me-blocks');
    expect(expert).not.toContain('Controller chat');
  });
});
