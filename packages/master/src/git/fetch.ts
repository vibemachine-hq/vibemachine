/**
 * Neutral fetch plumbing shared by every HTTP git provider (Gitea, GitHub, GitLab; VM-790): the injectable fetch
 * signature and a readable failure cause. Lives apart from the concrete providers so they never import each other
 * (architecture rule in `packages/master/test/extensions.test.ts`).
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * `fetch` that follows one redirect within the same origin (VM-2312: the API's answer for a renamed repo). A redirect
 * to another origin is refused, so the token never leaves the provider.
 */
export function followSameOrigin(fetchFn: FetchLike): FetchLike {
  return async (url, init) => {
    const res = await fetchFn(url, { ...init, redirect: 'manual' });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    await res.body?.cancel().catch(() => undefined);
    const next = new URL(location, url);
    if (next.origin !== new URL(url).origin) throw new TypeError('redirect to another origin refused');
    return fetchFn(next.href, { ...init, redirect: 'error' });
  };
}

/** Socket errors from before a connection existed. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** Whether the server may have got the request of a failed fetch: false only when no connection was made (VM-3164). */
export function maybeReceived(err: unknown): boolean {
  const cause = err instanceof Error ? (err as Error & { cause?: { code?: unknown } }).cause : undefined;
  return !(typeof cause?.code === 'string' && NOT_CONNECTED.has(cause.code));
}

/**
 * Readable cause of a failed fetch (task 415): undici throws `TypeError: fetch failed` with the socket error as
 * `cause`, a timeout is a `TimeoutError`. Never the URL or the raw message (they may carry secrets).
 */
export function fetchFailure(err: unknown, timeoutMs: number): string {
  if (!(err instanceof Error)) return 'request failed';
  if (err.name === 'TimeoutError' || err.name === 'AbortError')
    return `timed out after ${Math.round(timeoutMs / 1000)} s`;
  const cause = (err as Error & { cause?: unknown }).cause as { code?: unknown; message?: unknown } | undefined;
  const code = typeof cause?.code === 'string' ? cause.code : '';
  switch (code) {
    case 'ECONNREFUSED':
      return 'connection refused';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'DNS lookup failed';
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
      return 'connection reset';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'host unreachable';
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'connection timed out';
  }
  if (/CERT|SSL|TLS|SELF_SIGNED/i.test(code)) return `TLS certificate error (${code})`;
  if (code) return code;
  if (typeof cause?.message === 'string' && /redirect/i.test(cause.message)) return 'redirect refused';
  // Not the message itself: it may echo request details (headers, the token).
  return 'request failed';
}
