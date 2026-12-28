/**
 * Pages in chunks of their own (VM-3085): the first open loads the shell, the dashboard, the inbox and the board; every
 * other page comes when it is opened, or in the background once the app is idle (`usePagePreload`), so opening one
 * later does not wait. Not `React.lazy`: a page already loaded renders at once, without a skeleton in between, and a
 * failed load is tried again.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { updateWatcher } from '../lib/update.js';
import { Skeleton } from './Skeleton.js';

const loaders: (() => Promise<void>)[] = [];

/**
 * The page `load` brings; until it is there `fallback`, a skeleton by default (null for a drawer or a dialog). A failed
 * load goes to the error boundary around it. `preload: false`: only when opened, never in the background.
 */
export function lazyPage<P extends object>(
  load: () => Promise<ComponentType<P>>,
  { fallback = <Skeleton />, preload = true }: { fallback?: ReactNode; preload?: boolean } = {},
): ComponentType<P> {
  let Page: ComponentType<P> | null = null;
  let pending: Promise<void> | null = null;
  const ready = () =>
    (pending ??= load().then(
      (page) => {
        Page = page;
      },
      (err: unknown) => {
        pending = null;
        throw err;
      },
    ));
  if (preload) loaders.push(ready);
  return function LazyPage(props: P) {
    const client = useQueryClient();
    const [, setLoaded] = useState(false);
    const [error, setError] = useState<Error | null>(null);
    useEffect(() => {
      if (Page) return;
      let mounted = true;
      ready().then(
        () => mounted && setLoaded(true),
        () => {
          if (!mounted) return;
          // Mostly an update: the master no longer has this build's files. The page then reloads itself.
          void updateWatcher(client).check();
          setError(new Error('This page could not be loaded from the master.'));
        },
      );
      return () => {
        mounted = false;
      };
    }, [client]);
    if (error) throw error;
    return Page ? <Page {...props} /> : fallback;
  };
}

/** Loads every page, one after the other; `idle` waits before each. A failure is left to the page's own load. */
export async function preloadPages(idle: () => Promise<void> = async () => undefined): Promise<void> {
  // A page may bring pages of its own (the board its task drawer): they join the list while it runs.
  for (const load of loaders) {
    await idle();
    await load().catch(() => undefined);
  }
}

/** Safari has no `requestIdleCallback`. */
const whenIdle = () =>
  new Promise<void>((done) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => done(), { timeout: 5_000 });
    else setTimeout(done, 200);
  });

export const PRELOAD_AFTER_MS = 3_000;

/** Fetches the other pages once the first one had time to load; not when the browser is asked to save data. */
export function usePagePreload(): void {
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    if ((navigator as { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const timer = setTimeout(() => void preloadPages(whenIdle), PRELOAD_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
}
