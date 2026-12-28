// Pages in chunks of their own (VM-3085): skeleton, loaded page, background load.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import type { ComponentType } from 'react';
import { describe, expect, it } from 'vitest';
import { lazyPage, preloadPages } from './lazyPage.js';

const render = (Page: ComponentType<{ name: string }>) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <Page name="Ada" />
    </QueryClientProvider>,
  );
const Hello = ({ name }: { name: string }) => <p>Hello {name}</p>;

describe('lazyPage', () => {
  it('shows a skeleton, or its fallback, until the page is loaded; then the page at once', async () => {
    const Page = lazyPage(async () => Hello);
    const Drawer = lazyPage(async () => Hello, { fallback: null });
    expect(render(Page)).toContain('Loading…');
    expect(render(Drawer)).toBe('');
    await preloadPages();
    expect(render(Page)).toContain('Ada');
    expect(render(Drawer)).toContain('Ada');
  });

  it('loads a page once, tries a failed one again and goes on with the others', async () => {
    let good = 0;
    let bad = 0;
    const Flaky = lazyPage<{ name: string }>(async () => {
      if (++bad === 1) throw new Error('404');
      return Hello;
    });
    const Next = lazyPage(async () => {
      good++;
      return Hello;
    });
    await preloadPages();
    expect(render(Flaky)).toContain('Loading…');
    expect(render(Next)).toContain('Ada');
    await preloadPages();
    expect(render(Flaky)).toContain('Ada');
    expect([bad, good]).toEqual([2, 1]);
  });

  it('loads the pages a loaded page brings; leaves out `preload: false`; waits before each', async () => {
    let inner: ComponentType<{ name: string }> | undefined;
    const Rare = lazyPage(async () => Hello, { preload: false });
    lazyPage(async () => {
      inner = lazyPage(async () => Hello);
      return Hello;
    });
    let waits = 0;
    await preloadPages(async () => void waits++);
    expect(render(inner!)).toContain('Ada');
    expect(render(Rare)).toContain('Loading…');
    expect(waits).toBeGreaterThanOrEqual(2);
  });
});
