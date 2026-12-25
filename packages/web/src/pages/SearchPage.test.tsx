// Search screen (task 72): query field, type chips, project select, highlighted typed hits with correct links.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SearchHit } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../ui/projects.js';
import {
  SEARCH_PAGE_LIMIT,
  SearchPage,
  countText,
  fieldText,
  totalOf,
  hitHref,
  parseTypes,
  searchHref,
  searchKey,
  plainMarkdown,
  searchTypeTone,
  snippetAdds,
  splitHighlights,
  toggleType,
  type SearchData,
} from './SearchPage.js';

const P1 = '01JPROJ0000000000000000001';

function hit(over: Partial<SearchHit>): SearchHit {
  return {
    type: 'task',
    id: '01JTASK0000000000000000001',
    project_id: P1,
    key: 'SH-12',
    title: 'Checkout page',
    status: 'in_progress',
    snippet: 'Build the \uE000checkout\uE001 page with <b>cards</b>',
    rank: -3.2,
    ...over,
  };
}

const task = hit({});
const inbox = hit({
  type: 'inbox',
  id: '01JITEM0000000000000000001',
  key: null,
  title: 'Which payment provider for checkout?',
  status: 'open',
  snippet: 'Stripe or \uE000checkout\uE001 by Adyen',
});
const memory = hit({
  type: 'memory',
  id: '01JMEM00000000000000000001',
  key: null,
  title: 'Checkout decisions',
  status: 'decision',
  snippet: '\uE000Checkout\uE001 uses **SQLite**',
});

function render(path: string, data: SearchData | null, key = searchKey('checkout', [], null, SEARCH_PAGE_LIMIT)) {
  const client = new QueryClient();
  client.setQueryData(PROJECTS_KEY, [{ id: P1, slug: 'shop', name: 'Shop' }]);
  if (data) client.setQueryData(key, data);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={path}>
        <SearchPage />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('search helpers (task 72)', () => {
  it('splits U+E000…U+E001 marks into parts; Markdown bold and stray delimiters are plain text (VM-359)', () => {
    const m = (t: string) => `\uE000${t}\uE001`;
    expect(splitHighlights(`a ${m('b')} c ${m('d')}`)).toEqual([
      { text: 'a ', mark: false },
      { text: 'b', mark: true },
      { text: ' c ', mark: false },
      { text: 'd', mark: true },
    ]);
    expect(splitHighlights(m('x'))).toEqual([{ text: 'x', mark: true }]);
    // Source bold is never a hit (its markers are dropped); the real hit still is.
    expect(splitHighlights(`with VAT per country **in progress** (SH-12) - Next: ${m('cart')} badge`)).toEqual([
      { text: 'with VAT per country in progress (SH-12) - Next: ', mark: false },
      { text: 'cart', mark: true },
      { text: ' badge', mark: false },
    ]);
    expect(splitHighlights('a **b** c')).toEqual([{ text: 'a b c', mark: false }]);
    expect(splitHighlights(`**${m('cart')} badge** bug`)).toEqual([
      { text: 'cart', mark: true },
      { text: ' badge bug', mark: false },
    ]);
    expect(splitHighlights(`*${m('cart')}*`)).toEqual([
      { text: '*', mark: false },
      { text: 'cart', mark: true },
      { text: '*', mark: false },
    ]);
    // The half of a pair the snippet cut off goes too (VM-1823); globs and spaced asterisks stay as they are.
    expect(splitHighlights(`…badge** ${m('cart')}`)).toEqual([
      { text: '…badge ', mark: false },
      { text: 'cart', mark: true },
    ]);
    expect(splitHighlights(`see **${m('cart')} badge…`)).toEqual([
      { text: 'see ', mark: false },
      { text: 'cart', mark: true },
      { text: ' badge…', mark: false },
    ]);
    expect(splitHighlights('src/** and 2 ** 3')).toEqual([{ text: 'src/** and 2 ** 3', mark: false }]);
    // Unclosed or stray delimiters are dropped, their text stays plain.
    expect(splitHighlights('a \uE000b')).toEqual([{ text: 'a b', mark: false }]);
    expect(splitHighlights(`a\uE001 ${m('b')}`)).toEqual([
      { text: 'a ', mark: false },
      { text: 'b', mark: true },
    ]);
    expect(splitHighlights('')).toEqual([]);
    expect(splitHighlights('plain')).toEqual([{ text: 'plain', mark: false }]);
  });

  it('an inbox digest snippet cut inside bold and a link reads as plain text (VM-1823)', () => {
    const m = (t: string) => `\uE000${t}\uE001`;
    const parts = splitHighlights(
      `…done** (1) [milestone M1 done: ${m('Playlist')} export — длинное название этапа](/projects/sync…`,
    );
    expect(parts.map((p) => p.text).join('')).toBe(
      '…done (1) milestone M1 done: Playlist export — длинное название этапа…',
    );
    expect(parts.find((p) => p.mark)?.text).toBe('Playlist');
    expect(plainMarkdown('…M1 export](/projects/sync-music/milestones) and more')).toBe('…M1 export and more');
    expect(plainMarkdown('1 merge · [milestone M1 do…')).toBe('1 merge · milestone M1 do…');
    expect(plainMarkdown('[a](/x) and [b](/y)')).toBe('a and b');
    expect(plainMarkdown('arr[0] = x')).toBe('arr[0] = x');
  });

  it('links each hit type to its screen', () => {
    const slugOf = (id: string) => (id === P1 ? 'shop' : undefined);
    expect(hitHref(task, slugOf)).toBe(`/projects/shop/board?task=${task.id}`);
    expect(hitHref(inbox, slugOf)).toBe(`/inbox?item=${inbox.id}`);
    expect(hitHref(memory, slugOf)).toBe(`/projects/shop/memory?entry=${memory.id}`);
    // Projects not loaded yet: the id works as the project reference.
    expect(hitHref(task, () => undefined)).toBe(`/projects/${P1}/board?task=${task.id}`);
    expect(hitHref({ ...inbox, project_id: null }, slugOf)).toBe(`/inbox?item=${inbox.id}`);
    // Run transcripts (task VM-9): the run page; the global controller's runs open its page.
    const run = { ...task, type: 'run' as const };
    expect(hitHref(run, slugOf)).toBe(`/projects/shop/runs/${run.id}`);
    expect(hitHref(run, slugOf, (id) => id === P1)).toBe('/controller');
  });

  it('parses and toggles type filters; all types = no filter', () => {
    expect(parseTypes('memory,bogus,task,task')).toEqual(['task', 'memory']);
    expect(parseTypes(null)).toEqual([]);
    expect(toggleType([], 'inbox')).toEqual(['inbox']);
    expect(toggleType(['inbox'], 'inbox')).toEqual([]);
    expect(toggleType(['memory', 'inbox', 'run'], 'task')).toEqual([]);
    expect(toggleType(['memory', 'inbox'], 'task')).toEqual(['task', 'inbox', 'memory']);
    expect(toggleType(['memory'], 'task')).toEqual(['task', 'memory']);
  });

  it('query keys start with search and normalise the type order; hrefs and tones', () => {
    expect(searchKey('x', ['memory', 'task'], null, 50)).toEqual([
      'search',
      'list',
      'x',
      'memory,task',
      'all',
      50,
      'any',
    ]);
    expect(searchKey('x', ['task', 'memory'], P1, 5)[3]).toBe('memory,task');
    expect(searchKey('x', [], P1, 5)).toEqual(['search', 'list', 'x', 'all', P1, 5, 'any']);
    expect(searchHref(' a b ')).toBe('/search?q=a+b');
    expect(searchHref('', ['task'], P1)).toBe(`/search?types=task&project=${P1}`);
    expect(searchHref('')).toBe('/search');
    expect(searchTypeTone('task')).toBe('blue');
    // Orange is reserved for actions (VM-379).
    expect(searchTypeTone('inbox')).toBe('yellow');
    expect(searchTypeTone('memory')).toBe('teal');
  });

  it('snippets drop Markdown block markers at line starts, keep inline dashes (VM-379)', () => {
    const m = (t: string) => `\uE000${t}\uE001`;
    expect(plainMarkdown('## Now\n- Checkout with VAT\n  * nested\n1. first\n> quoted')).toBe(
      'Now\nCheckout with VAT\n  nested\nfirst\nquoted',
    );
    expect(plainMarkdown('…### Open items\n- SH-12 [in_progress]')).toBe('…Open items\nSH-12 [in_progress]');
    expect(plainMarkdown(`${m('##')} x`)).toBe(`${m('##')} x`);
    expect(plainMarkdown(`- ${m('cart')} badge - stale`)).toBe(`${m('cart')} badge - stale`);
    expect(plainMarkdown('a - b #1 and 2. c')).toBe('a - b #1 and 2. c');
    expect(plainMarkdown('see [the item](/inbox?item=01M8ABC) and [x](https://example.com/a)')).toBe(
      'see the item and x',
    );
    expect(splitHighlights(`…## Now\n- ${m('Checkout')}`)).toEqual([
      { text: '…Now\n', mark: false },
      { text: 'Checkout', mark: true },
    ]);
  });
});

describe('search screen (task 72)', () => {
  it('renders typed hits with highlights, escaped text, meta and links', () => {
    const html = render('/search?q=checkout', {
      items: [task, inbox, memory],
      counts: { task: 1, inbox: 1, memory: 1, run: 0 },
      ms: 12,
    });
    expect(html).toContain('Checkout page');
    expect(html).toContain('SH-12');
    expect(html).toContain('Shop');
    expect(html).toContain('in progress');
    expect(html).toMatch(/<mark[^>]*color-mix\(in srgb, var\(--ac\) 28%, transparent\)[^>]*>checkout<\/mark>/);
    expect(html).toContain('&lt;b&gt;cards&lt;/b&gt;');
    expect(html).not.toContain('<b>cards</b>');
    expect(html).toContain(`href="/projects/shop/board?task=${task.id}"`);
    expect(html).toContain(`href="/inbox?item=${inbox.id}"`);
    expect(html).toContain(`href="/projects/shop/memory?entry=${memory.id}"`);
    expect(html).toMatch(/>3<\/span> results/);
    expect(html).toContain('12 ms');
    expect(html).toContain('value="checkout"');
  });

  it('a snippet the title already contains is left out; matching labels are tags (VM-2765)', () => {
    const title = 'Checkout: when a customer switches the country, recompute VAT';
    expect(snippetAdds({ title, snippet: '\uE000Checkout\uE001: when a customer…' })).toBe(false);
    expect(snippetAdds({ title, snippet: '…a customer\nswitches the \uE000country\uE001…' })).toBe(false);
    expect(snippetAdds({ title, snippet: '' })).toBe(false);
    expect(snippetAdds({ title, snippet: 'the \uE000checkout\uE001 page' })).toBe(true);
    const html = render('/search?q=checkout', {
      items: [hit({ title: 'Prices', snippet: '', labels: ['checkout', 'pre-checkout'] })],
      counts: { task: 1 },
      ms: 3,
    });
    expect(html).toMatch(/>checkout<\/span>/);
    expect(html).toMatch(/>pre-checkout<\/span>/);
    expect(html).not.toContain('<mark');
  });

  it('type chips with counts and the project select', () => {
    const html = render('/search?q=checkout', {
      items: [task, inbox, memory],
      counts: { task: 1, inbox: 1, memory: 1, run: 0 },
      ms: 3,
    });
    expect(html).toMatch(/aria-pressed="true"[^>]*>All</);
    for (const s of ['Tasks', 'Inbox', 'Memory', 'All projects']) expect(html).toContain(s);
    expect(html).toContain(`<option value="${P1}">Shop</option>`);
    expect(html).toMatch(/>Tasks<span class="font-mono text-tx3">1<\/span>/);
  });

  it('chips show per-type counts of the whole match, the header the total; Load more past the first page (VM-699)', () => {
    // The merged top 50 are all memory, yet tasks and inbox items match too.
    const page = Array.from({ length: SEARCH_PAGE_LIMIT }, (_, i) =>
      hit({ ...memory, id: `01JMEM${String(i).padStart(20, '0')}` }),
    );
    const html = render('/search?q=checkout', {
      items: page,
      counts: { task: 420, inbox: 1000, memory: 320, run: 0 },
      ms: 4,
    });
    expect(html).toMatch(/>Tasks<span class="font-mono text-tx3">420<\/span>/);
    expect(html).toMatch(/>Inbox<span class="font-mono text-tx3">1000\+<\/span>/);
    expect(html).toMatch(/>Memory<span class="font-mono text-tx3">320<\/span>/);
    expect(html).toMatch(/>Transcripts<span class="font-mono text-tx3">0<\/span>/);
    expect(html).toMatch(/>1000\+<\/span> results/);
    expect(html).toContain('showing 50');
    expect(html).toContain('Load 50 more');
    // A short last page or everything shown: no Load more.
    const all = render('/search?q=checkout', {
      items: [task],
      counts: { task: 1, inbox: 0, memory: 0, run: 0 },
      ms: 1,
    });
    expect(all).not.toContain('Load 50 more');
    expect(all).not.toContain('showing');
  });

  it('count helpers (VM-699)', () => {
    expect(countText(999)).toBe('999');
    expect(countText(1000)).toBe('1000+');
    expect(totalOf({ task: 3, inbox: 2, memory: 1 }, [])).toBe(6);
    expect(totalOf({ task: 3, inbox: 2, memory: 1 }, ['inbox', 'run'])).toBe(2);
    expect(totalOf(undefined, [])).toBeNull();
  });

  it('filters come from the URL and select the matching query', () => {
    const key = searchKey('checkout', ['inbox'], P1, SEARCH_PAGE_LIMIT);
    const html = render(
      `/search?q=checkout&types=inbox&project=${P1}`,
      { items: [inbox], counts: { inbox: 1 }, ms: 1 },
      key,
    );
    expect(html).toMatch(/aria-pressed="true"[^>]*>Inbox</);
    expect(html).toContain(`<option value="${P1}" selected="">Shop</option>`);
    expect(html).toMatch(/>1<\/span> result(?!s)/);
  });

  it('empty query, loading and no-results states', () => {
    expect(render('/search', null)).toContain('Search tasks, inbox and memory');
    expect(render('/search?q=checkout', null)).toContain('Searching…');
    const none = render('/search?q=checkout', { items: [], counts: {}, ms: 2 });
    expect(none).toContain('No results for “checkout”.');
    const filtered = render(
      '/search?q=checkout&types=task',
      { items: [], counts: {}, ms: 2 },
      searchKey('checkout', ['task'], null, SEARCH_PAGE_LIMIT),
    );
    expect(filtered).toContain('with these filters');
    expect(filtered).toContain('Clear filters');
  });

  it('shows the error state with a retry', () => {
    // A failed query is shown as failed (not re-fetched on mount) when the client does not retry on mount.
    const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    const key = searchKey('boom', [], null, SEARCH_PAGE_LIMIT);
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({
        status: 'error',
        error: new Error('master down'),
        fetchStatus: 'idle',
      });
    const html = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/search?q=boom">
          <SearchPage />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Could not load the results: Master down.');
    expect(html).toContain('Retry');
  });
});

describe('search date filter (task 385)', () => {
  it('maps the date filter to since', async () => {
    const { sinceOf } = await import('./SearchPage.js');
    const now = Date.parse('2026-11-27T10:30:42.000Z');
    expect(sinceOf(null, now)).toBeUndefined();
    expect(sinceOf('nonsense', now)).toBeUndefined();
    expect(sinceOf('24h', now)).toBe('2026-11-26T10:30:00.000Z');
  });
});

describe('the query field and the URL (VM-2542)', () => {
  it('keeps what is typed when its own query comes back, and follows a query from elsewhere', () => {
    // A space before a pause: the URL has the trimmed query.
    expect(fieldText('checkout ', 'checkout', 'checkout')).toBe('checkout ');
    // Typed on before the URL change arrived.
    expect(fieldText('checkout vat', 'checkout', 'checkout')).toBe('checkout vat');
    expect(fieldText('  ', '', '')).toBe('  ');
    // The top bar's search, Back, a cleared query.
    expect(fieldText('checkout ', 'cart', 'checkout')).toBe('cart');
    expect(fieldText('checkout', '', 'checkout')).toBe('');
  });
});
