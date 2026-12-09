/**
 * `useSearchParams` whose functional updates start from the URL as it is now (task VM-1410). React Router applies a
 * navigation's location inside `startTransition`: the browser's URL changes at once, the components see it a render
 * later. Its `setSearchParams(prev => …)` hands `prev` from the last render, so a second filter change right after the
 * first (pick a type, then a project) was built on the URL before the first and dropped it. Here `prev` is the live
 * URL whenever the router shows the browser's own location (a BrowserRouter); otherwise (memory or static routers in
 * tests) the router's params as before.
 */
import { useCallback } from 'react';
import { useLocation, useSearchParams, type NavigateOptions } from 'react-router';

/** The query the updater should start from: the browser's when it shows this route, else the router's. */
export function liveSearch(routerPath: string, routerParams: URLSearchParams, win?: Pick<Window, 'location'>) {
  const w = win ?? (typeof window === 'undefined' ? undefined : window);
  if (w && samePath(w.location.pathname, routerPath)) return new URLSearchParams(w.location.search);
  return new URLSearchParams(routerParams);
}

function samePath(browser: string, router: string): boolean {
  if (browser === router) return true;
  try {
    return decodeURI(browser) === router;
  } catch {
    return false;
  }
}

export function useLiveSearchParams(): [
  URLSearchParams,
  (next: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams), opts?: NavigateOptions) => void,
] {
  const [params, setParams] = useSearchParams();
  const { pathname } = useLocation();
  const set = useCallback(
    (next: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams), opts?: NavigateOptions) =>
      setParams(typeof next === 'function' ? next(liveSearch(pathname, params)) : next, opts),
    [setParams, pathname, params],
  );
  return [params, set];
}
