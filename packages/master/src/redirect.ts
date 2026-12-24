/**
 * Redirects of addresses the owner entered for a POST (ntfy server, automation and gate webhooks; VM-2399, VM-2488).
 * They are not followed (`redirect: 'manual'`): fetch would repeat a 301/302/303 as a GET without the message and take
 * the web page's 200 for a delivery, and a signature or token would go wherever the redirect points.
 */

/** Where a redirect leads, without its query (a login page's may echo the request) or a login in the URL. */
export function redirectTarget(from: string, location: string | null): string {
  const to = location && URL.canParse(location, from) ? new URL(location, from) : null;
  return to ? `${to.origin}${to.pathname}` : 'another address';
}

/** For an answer that redirects: what is wrong and what to do about it; null for every other answer. */
export async function redirectRefusal(from: string, res: Response): Promise<string | null> {
  if (res.status < 300 || res.status >= 400) return null;
  await res.body?.cancel();
  return `it redirects to ${redirectTarget(from, res.headers.get('location'))}; set the final address as the URL`;
}
