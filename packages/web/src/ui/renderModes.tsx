/**
 * Test helper of the simple mode kit (VM-2197): renders a component in simple and in expert mode, so a page task
 * checks both with one call. The mode reaches both the kit (`UiModeProvider`) and `useSimple()` / `useUiMode()` (the
 * owner preferences in the query cache), as under the shell. Static HTML (`renderToString`), as the other web tests.
 * Only tests import it.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { OwnerPreferences, UiMode } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { PREFERENCES_KEY } from './pins.js';
import { UiModeProvider } from './simple.js';

export interface RenderModeOptions {
  /** The router location (default `/`). */
  location?: string;
  /** Fills the query cache before the render (data the component reads). */
  seed?: (client: QueryClient) => void;
}

/** The component's static HTML in one mode. */
export function renderInMode(node: ReactNode, mode: UiMode, opts: RenderModeOptions = {}): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData<OwnerPreferences>(PREFERENCES_KEY, {
    pinned_projects: [],
    version: 1,
    updated_at: null,
    ui_mode: mode,
  } as OwnerPreferences);
  opts.seed?.(client);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location={opts.location ?? '/'}>
        <UiModeProvider mode={mode}>{node}</UiModeProvider>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** The component's static HTML in both modes: `const { simple, expert } = renderBothModes(<X />)`. */
export function renderBothModes(node: ReactNode, opts: RenderModeOptions = {}): Record<UiMode, string> {
  return { simple: renderInMode(node, 'simple', opts), expert: renderInMode(node, 'expert', opts) };
}
