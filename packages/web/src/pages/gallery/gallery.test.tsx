// Gallery (task VM-3126): filters in the address and as an API query, links to the source, the compared pair, tiles.
import type { GalleryItem } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { galleryKey, GalleryPage } from './GalleryPage.js';
import {
  activeFilters,
  comparePair,
  dayStart,
  galleryQuery,
  parseFilters,
  runRef,
  sliderKey,
  sourceHref,
  sourceText,
  togglePick,
} from './galleryModel.js';

const RUN = '01JAAAAAAAAAAAAAAA2CACWKZM';
const item = (over: Partial<GalleryItem> = {}): GalleryItem => ({
  id: '01JART00000000000000000001',
  version: 1,
  project_id: '01JPR0000000000000000000001',
  run_id: RUN,
  task_ids: [],
  kind: 'screenshot',
  name: 'home.png',
  mime: 'image/png',
  size: 2048,
  sha256: 'x',
  created_at: '2026-12-01T10:00:00.000Z',
  created_by: 'owner',
  expires_at: '2026-12-31T10:00:00.000Z',
  media: 'image',
  source: 'run',
  project: { slug: 'shop', name: 'Shop', internal: false },
  run: { id: RUN, mode: 'test', chat_id: null },
  tasks: [],
  ...over,
});
const none = parseFilters(new URLSearchParams());

describe('gallery model (VM-3126)', () => {
  it('reads the filters of the address, drops unknown ones and builds the query', () => {
    const f = parseFilters(
      new URLSearchParams('type=video&source=chat&task=SH-3&run=run 2cacwkzm&from=2026-12-01&to=2026-12-02'),
    );
    expect(activeFilters(f)).toBe(5);
    expect(galleryQuery(f, 'P1', 'next')).toEqual({
      limit: 60,
      project: 'P1',
      media: 'video',
      source: 'chat',
      task: 'SH-3',
      run: '2cacwkzm',
      since: new Date(2026, 11, 1).toISOString(),
      until: new Date(2026, 11, 3).toISOString(),
      cursor: 'next',
    });
    expect(parseFilters(new URLSearchParams('type=text&source=x&from=soon'))).toEqual(none);
    expect(galleryQuery(none)).toEqual({ limit: 60 });
    expect([runRef('abc'), runRef('2cac wkzm'), runRef(RUN)]).toEqual([null, null, RUN]);
    expect(dayStart('2026-13')).toBeNull();
  });

  it('names and links the source: task, run, chats, and what is gone', () => {
    const task = { id: 'T', key: 'SH-3', title: 'Cover' };
    expect(sourceHref(item())).toBe(`/projects/shop/runs/${RUN}?tab=artifacts`);
    expect(sourceText(item())).toBe('test run 2cacwkzm');
    const own = item({ source: 'task', run: null, run_id: null, tasks: [task] });
    expect([sourceText(own), sourceHref(own)]).toEqual(['SH-3 Cover', '/projects/shop/board?task=SH-3']);
    const chat = (mode: 'chat' | 'controller', chat_id: string | null = null, internal = false) =>
      sourceHref(
        item({ source: 'chat', run: { id: RUN, mode, chat_id }, project: { slug: 'shop', name: 'Shop', internal } }),
      );
    expect(chat('chat')).toBe(`/projects/shop/chats/${RUN}`);
    expect(chat('controller')).toBe('/projects/shop/controller');
    expect(chat('controller', 'C2', true)).toBe('/controller?chat=C2');
    expect(sourceHref(item({ run: null }))).toBeNull();
    expect(sourceText(item({ run: null }))).toBe('Deleted run 2cacwkzm');
  });

  it('compares two pictures, the older left; a third replaces the first picked', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id, i) => ({ id, created_at: `2026-12-0${3 - i}` })) as [
      never,
      never,
      never,
    ];
    expect(togglePick(togglePick(togglePick([], a), b), c)).toEqual([b, c]);
    expect(togglePick([a, b], a)).toEqual([b]);
    expect(comparePair([a, b])).toEqual([b, a]);
    expect(comparePair([a])).toBeNull();
    expect([sliderKey(50, 'ArrowLeft'), sliderKey(99, 'ArrowRight'), sliderKey(5, 'Home'), sliderKey(5, 'a')]).toEqual([
      48,
      100,
      0,
      null,
    ]);
  });
});

function render(items: GalleryItem[], { search = '', next = null as string | null, project = true } = {}) {
  const client = new QueryClient();
  const id = project ? 'P1' : undefined;
  client.setQueryData(galleryKey(galleryQuery(parseFilters(new URLSearchParams(search)), id)), {
    pages: [{ items, next_cursor: next }],
    pageParams: [undefined],
  });
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={`/gallery?${search}`}>
        <GalleryPage {...(project ? { project: { id: 'P1', slug: 'shop' } } : {})} />
      </StaticRouter>
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '');
}

describe('gallery page (VM-3126)', () => {
  it('shows each type its own way and offers the next page', () => {
    const html = render(
      [
        item(),
        item({ id: 'V', name: 'demo.mp4', media: 'video' }),
        item({ id: 'A', name: 'jingle.mp3', media: 'audio' }),
        item({ id: 'D', name: 'report.pdf', media: 'pdf' }),
      ],
      { next: 'c' },
    );
    expect(html).toContain('aria-label="View home.png"');
    expect(html.match(/aria-label="Compare [^"]+"/g)).toEqual(['aria-label="Compare home.png"']);
    expect(html).toMatch(/<video[^>]*controls/);
    // The file is not asked for before the tile is near the window.
    expect(html).not.toMatch(/<video[^>]*src=/);
    expect(html).toMatch(/<audio[^>]*src="\/api\/v1\/artifacts\/A\/content"/);
    // Only the sound takes two columns: its player needs the width for a seek bar (VM-3151).
    expect(html.match(/<li data-media="\w+" class="col-span-2 /g)).toEqual([
      '<li data-media="audio" class="col-span-2 ',
    ]);
    expect(html).toContain('aria-label="Open report.pdf"');
    expect(html).toContain('Load older');
    expect(html).not.toContain('>Shop<');
  });

  it('names the project across projects; says when nothing exists and when nothing matches', () => {
    expect(render([item()], { project: false })).toContain('>Shop<');
    expect(render([])).toContain('Nothing here yet');
    expect(render([], { search: 'name=zzz' })).toContain('Clear the filters');
  });
});
