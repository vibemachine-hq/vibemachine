/**
 * Share to VibeMachine (task VM-1780): the installed PWA is a Web Share Target (`share_target` in
 * `manifest.webmanifest`). Another app's share POSTs title, text, url and images to `/share`; the service worker keeps
 * them in the `vibem-share` cache and opens `/share?id=<id>`, where this module reads them back. `/share?text=…&url=…`
 * (GET, no files) works without the worker, e.g. from an iOS Shortcut.
 */

import { plural } from '../ui/format.js';

export const SHARE_CACHE = 'vibem-share';
const TITLE_MAX = 200;

export interface SharedContent {
  title: string;
  text: string;
  url: string;
  files: File[];
  /** Files the worker did not keep: `over` the most it keeps, or `empty` (VM-2717). */
  leftOut?: { over: number; empty: number };
}

interface StoredShare {
  title?: unknown;
  text?: unknown;
  url?: unknown;
  files?: { name?: unknown; type?: unknown }[];
  left_out?: { over?: unknown; empty?: unknown };
}

const count = (v: unknown) => (typeof v === 'number' && v > 0 ? v : 0);

/** Trimmed, with CRLF line breaks (form posts send them) as LF. */
const str = (v: unknown) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : '');

/** A share id as the worker makes it (`<base36 time>-<random>`); anything else is not looked up. */
export function isShareId(id: string | null): id is string {
  return !!id && /^[0-9a-z]{1,12}-[0-9a-z]{1,12}$/.test(id);
}

/** What `?title=&text=&url=` of a GET `/share` carries (no files). */
export function shareFromQuery(params: URLSearchParams): SharedContent {
  return { title: str(params.get('title')), text: str(params.get('text')), url: str(params.get('url')), files: [] };
}

/** Nothing shared at all. */
export function isEmptyShare(s: SharedContent): boolean {
  return !s.title && !s.text && !s.url && s.files.length === 0;
}

/** Says which shared files did not arrive, or null when all did. */
export function leftOutNote(s: SharedContent): string | null {
  const { over, empty } = s.leftOut ?? { over: 0, empty: 0 };
  const were = (n: number) => (n === 1 ? 'was' : 'were');
  const parts: string[] = [];
  if (over) {
    const kept = s.files.length;
    parts.push(`Only the first ${kept} of ${kept + over} shared files arrived: ${over} ${were(over)} left out.`);
  }
  if (empty) parts.push(`${plural(empty, 'shared file')} ${were(empty)} empty and left out.`);
  return parts.length ? parts.join(' ') : null;
}

/** Android apps often put the link into `text` and leave `url` empty: the first http(s) link of the text. */
export function linkOf(s: Pick<SharedContent, 'text' | 'url'>): string {
  if (s.url) return s.url;
  return /https?:\/\/\S+/.exec(s.text)?.[0] ?? '';
}

function clip(line: string): string {
  const one = line.replace(/\s+/g, ' ').trim();
  return one.length > TITLE_MAX ? `${one.slice(0, TITLE_MAX - 1).trimEnd()}…` : one;
}

/**
 * The task title a share suggests: the shared title, else the first line of the text that is not only the link, else
 * the link's host and path, else a name for a lone screenshot.
 */
export function taskTitleOf(s: SharedContent): string {
  if (s.title) return clip(s.title);
  const link = linkOf(s);
  const line = s.text
    .split('\n')
    .map((l) => (link ? l.replace(link, '') : l).trim())
    .find((l) => l.length > 0);
  if (line) return clip(line);
  if (link) {
    try {
      const u = new URL(link);
      return clip(`${u.host}${u.pathname === '/' ? '' : u.pathname}`);
    } catch {
      return clip(link);
    }
  }
  if (s.files.length > 1) return `Shared screenshots (${s.files.length})`;
  if (s.files.length === 1) return 'Shared screenshot';
  return '';
}

/** The text of the share: its text, then its link when the text does not contain it already. */
export function shareBodyOf(s: Pick<SharedContent, 'text' | 'url'>): string {
  const parts = [s.text];
  if (s.url && !s.text.includes(s.url)) parts.push(s.url);
  return parts.filter(Boolean).join('\n\n');
}

/** Reads a share the service worker kept; null when it is gone (sent already, pruned after a day) or unreadable. */
export async function readShare(
  id: string,
  store: CacheStorage | undefined = globalThis.caches,
): Promise<SharedContent | null> {
  if (!store || !isShareId(id)) return null;
  try {
    const cache = await store.open(SHARE_CACHE);
    const meta = await cache.match(`/__share/${id}`);
    if (!meta) return null;
    const stored = (await meta.json()) as StoredShare;
    const files: File[] = [];
    for (const [i, f] of (stored.files ?? []).entries()) {
      const res = await cache.match(`/__share/${id}/${i}`);
      if (!res) continue;
      const blob = await res.blob();
      const type = str(f.type) || blob.type;
      files.push(new File([blob], str(f.name) || `shared-${i + 1}.${type.split('/')[1] ?? 'bin'}`, { type }));
    }
    const leftOut = { over: count(stored.left_out?.over), empty: count(stored.left_out?.empty) };
    return { title: str(stored.title), text: str(stored.text), url: str(stored.url), files, leftOut };
  } catch {
    return null;
  }
}

/** Removes a share once it was sent (or dismissed). */
export async function dropShare(id: string, store: CacheStorage | undefined = globalThis.caches): Promise<void> {
  if (!store || !isShareId(id)) return;
  try {
    const cache = await store.open(SHARE_CACHE);
    for (const req of await cache.keys()) {
      const path = new URL(req.url).pathname;
      if (path === `/__share/${id}` || path.startsWith(`/__share/${id}/`)) await cache.delete(req);
    }
  } catch {
    // best effort: the worker prunes it after a day anyway
  }
}

const LAST_PROJECT = 'vibem.share.project';

/** The project the last share went to (picked again next time). */
export function lastShareProject(): string | null {
  try {
    return globalThis.localStorage?.getItem(LAST_PROJECT) ?? null;
  } catch {
    return null;
  }
}

export function rememberShareProject(id: string): void {
  try {
    globalThis.localStorage?.setItem(LAST_PROJECT, id);
  } catch {
    // private mode: no memory, no harm
  }
}
