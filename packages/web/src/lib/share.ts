/**
 * Share to VibeMachine (VM-1780): the installed PWA is a Web Share Target (`share_target` in `manifest.webmanifest`).
 * A share from another app POSTs `title`, `text`, `url` and `files` to `/share`; the service worker (`public/sw.js`)
 * keeps them in the `vibem-share` cache under an id and redirects to `/share?id=<id>`, where the Share page reads them
 * back (`readShare`) and turns them into a task draft or a controller message. The entry is dropped once sent.
 */

/** The service worker's cache of shares (kept apart from the shell cache it renews per build). */
export const SHARE_CACHE = 'vibem-share';

export interface SharedFileMeta {
  name: string;
  type: string;
  size: number;
}

/** What the service worker stored for one share. */
export interface ShareMeta {
  title: string;
  text: string;
  url: string;
  files: SharedFileMeta[];
  at: number;
}

export interface SharedItem {
  title: string;
  text: string;
  url: string;
  files: File[];
}

export const shareMetaPath = (id: string) => `/__share/${id}/meta`;
export const shareFilePath = (id: string, i: number) => `/__share/${id}/${i}`;

/** A share id as the service worker makes them (base-36 time + random); anything else is not looked up. */
export const isShareId = (id: string | null): id is string => !!id && /^[a-z0-9]{6,40}$/.test(id);

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The stored share, or null when there is none (sent already, another browser, no service worker). */
export async function readShare(
  id: string,
  store: CacheStorage | undefined = globalThis.caches,
): Promise<SharedItem | null> {
  if (!store || !isShareId(id)) return null;
  const cache = await store.open(SHARE_CACHE);
  const res = await cache.match(shareMetaPath(id));
  if (!res) return null;
  const meta = (await res.json()) as Partial<ShareMeta>;
  const files: File[] = [];
  for (const [i, f] of (Array.isArray(meta.files) ? meta.files : []).entries()) {
    const body = await cache.match(shareFilePath(id, i));
    if (!body) continue;
    const blob = await body.blob();
    files.push(new File([blob], str(f.name) || `shared-${i + 1}`, { type: str(f.type) || blob.type }));
  }
  return { title: str(meta.title), text: str(meta.text), url: str(meta.url), files };
}

/** Removes a share once it was sent (or discarded). */
export async function dropShare(id: string, store: CacheStorage | undefined = globalThis.caches): Promise<void> {
  if (!store || !isShareId(id)) return;
  const cache = await store.open(SHARE_CACHE);
  for (const req of await cache.keys()) {
    if (new URL(req.url).pathname.startsWith(`/__share/${id}/`)) await cache.delete(req);
  }
}

const TITLE_MAX = 200;

/** A one-line title of at most 200 characters, cut at a word where it can be. */
function oneLine(s: string): string {
  const line = s.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_MAX) return line;
  const cut = line.slice(0, TITLE_MAX - 1);
  const word = cut.replace(/\s+\S*$/, '');
  return `${word.length > TITLE_MAX / 2 ? word : cut}…`;
}

/** A link's host and path without the scheme ("github.com/a/b"), for a title. */
function linkTitle(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

/**
 * The task draft of a share: the title from the shared title, else the text's first line, else the link, else the
 * first file's name; the description holds the text and the link (when the text does not already contain it).
 */
export function shareDraft(s: Pick<SharedItem, 'title' | 'text' | 'url'> & { files?: readonly { name: string }[] }): {
  title: string;
  description: string;
} {
  const text = s.text.trim();
  const url = s.url.trim();
  const firstLine = text.split('\n').find((l) => l.trim()) ?? '';
  const title =
    oneLine(s.title) || oneLine(firstLine) || (url ? oneLine(linkTitle(url)) : '') || oneLine(s.files?.[0]?.name ?? '');
  const parts = [text, url && !text.includes(url) ? url : ''].filter(Boolean);
  return { title, description: parts.join('\n\n') };
}

/** The controller message of a share: title, text and link, each once. */
export function shareMessage(s: Pick<SharedItem, 'title' | 'text' | 'url'>): string {
  const title = s.title.trim();
  const text = s.text.trim();
  const url = s.url.trim();
  return [title && !text.includes(title) ? title : '', text, url && !text.includes(url) ? url : '']
    .filter(Boolean)
    .join('\n\n');
}

/** The project a share went to last (this browser), offered first next time. */
export const LAST_SHARE_PROJECT = 'vibem:share-project';
