/**
 * The master's clock (VM-2626): a browser's clock can be minutes off, and an expiry the master or a node sent must not
 * be read with it. Every answer has a `Date` header; only answers to writes count, a GET may come from a cache.
 */
let offset = 0;

/** Below this the difference is the header's whole seconds and the way back, not a wrong clock. */
const NOISE_MS = 3000;

/** Notes the master's time of an answer that arrived at `now`. */
export function noteMasterTime(method: string | undefined, date: string | null | undefined, now = Date.now()): void {
  if (!method || method.toUpperCase() === 'GET' || !date) return;
  const at = Date.parse(date);
  if (Number.isNaN(at)) return;
  offset = Math.abs(at - now) < NOISE_MS ? 0 : at - now;
}

/** Now, by the master's clock as last seen; the browser's until a write was answered. */
export const masterNow = (now = Date.now()): number => now + offset;
