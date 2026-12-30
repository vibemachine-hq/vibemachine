/** Gallery (task VM-3126): the filters in the address, the API query, links to the source and the compared pair. */
import type { GalleryItem, GallerySource, MediaType } from '@vibem/shared';
import { shortId } from '../../ui/format.js';
import { entityHref } from '../../ui/EntityLink.js';

/** Items a page loads. */
export const GALLERY_PAGE = 60;

export const MEDIA_LABELS: Record<MediaType, string> = {
  image: 'Pictures',
  video: 'Videos',
  audio: 'Audio',
  pdf: 'PDF',
};
export const MEDIA_FILTERS = Object.keys(MEDIA_LABELS) as MediaType[];
export const SOURCE_LABELS: Record<GallerySource, string> = { task: 'Tasks', run: 'Runs', chat: 'Chats' };
export const SOURCE_FILTERS = Object.keys(SOURCE_LABELS) as GallerySource[];

/** The filters as the address carries them; empty = off. */
export const FILTER_KEYS = ['type', 'source', 'project', 'task', 'run', 'name', 'from', 'to'] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];
export type GalleryFilters = Record<FilterKey, string>;

export function parseFilters(params: URLSearchParams): GalleryFilters {
  const f = Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k)?.trim() ?? ''])) as GalleryFilters;
  if (!(MEDIA_FILTERS as string[]).includes(f.type)) f.type = '';
  if (!(SOURCE_FILTERS as string[]).includes(f.source)) f.source = '';
  for (const k of ['from', 'to'] as const) if (dayStart(f[k]) === null) f[k] = '';
  return f;
}

/** How many filters are set besides the type, which has chips of its own, and those in `except`. */
export const activeFilters = (f: GalleryFilters, except: readonly FilterKey[] = []): number =>
  FILTER_KEYS.filter((k) => k !== 'type' && !except.includes(k) && f[k]).length;

/** A typed run (`run 2cacwkzm`, a whole id) as the API takes it; null while it is too short or no id. */
export function runRef(text: string): string | null {
  const id = text.trim().replace(/^run[\s:]+/i, '');
  return /^[0-9a-z]{4,26}$/i.test(id) ? id : null;
}

/** The start of a day (`2026-12-30`) `plus` days later, in the browser's time zone; null = not a day. */
export function dayStart(day: string, plus = 0): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plus);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** The query of a page; `project` fixes the project (its own Gallery tab). */
export function galleryQuery(f: GalleryFilters, project?: string, cursor?: string): Record<string, string | number> {
  const run = runRef(f.run);
  const entries: [string, string | null | undefined][] = [
    ['project', project ?? f.project],
    ['media', f.type],
    ['source', f.source],
    ['task', f.task],
    ['run', run],
    ['name', f.name],
    ['since', dayStart(f.from)],
    // The last day counts whole.
    ['until', dayStart(f.to, 1)],
    ['cursor', cursor],
  ];
  return { limit: GALLERY_PAGE, ...Object.fromEntries(entries.filter((e): e is [string, string] => !!e[1])) };
}

/** What a file came from, in words. */
export function sourceText(a: Pick<GalleryItem, 'source' | 'run' | 'run_id' | 'tasks' | 'project'>): string {
  if (a.source === 'task') return a.tasks[0] ? `${a.tasks[0].key} ${a.tasks[0].title}` : 'Deleted task';
  if (!a.run) return `Deleted run ${shortId(a.run_id ?? '')}`;
  if (a.run.mode === 'controller') return 'Controller chat';
  return a.run.mode === 'chat' ? `Chat ${shortId(a.run.id)}` : `${a.run.mode} run ${shortId(a.run.id)}`;
}

/** The page of the source; null when it is gone. */
export function sourceHref(a: Pick<GalleryItem, 'source' | 'run' | 'tasks' | 'project'>): string | null {
  const project = a.project.slug;
  if (a.source === 'task') return a.tasks[0] ? entityHref({ kind: 'task', project, key: a.tasks[0].key }) : null;
  if (!a.run) return null;
  // The Controller of all projects has a page of its own, with a chat per address.
  if (a.project.internal) {
    return a.run.chat_id ? `/controller?chat=${encodeURIComponent(a.run.chat_id)}` : '/controller';
  }
  const href = entityHref({ kind: 'run', project, id: a.run.id, mode: a.run.mode });
  return a.source === 'run' ? `${href}?tab=artifacts` : href;
}

/** The pictures to compare after a click on `item`: at most two, a third takes the place of the first. */
export function togglePick<T extends { id: string }>(picked: readonly T[], item: T): T[] {
  if (picked.some((p) => p.id === item.id)) return picked.filter((p) => p.id !== item.id);
  return [...picked, item].slice(-2);
}

/** Older picture left, newer right. */
export function comparePair<T extends { created_at: string }>(picked: readonly T[]): [T, T] | null {
  const [a, b] = picked;
  if (!a || !b) return null;
  return a.created_at <= b.created_at ? [a, b] : [b, a];
}

/** The slider after an arrow key, Home or End (percent); null = another key. */
export function sliderKey(at: number, key: string): number | null {
  const step: Record<string, number> = {
    ArrowLeft: -2,
    ArrowDown: -2,
    ArrowRight: 2,
    ArrowUp: 2,
    PageDown: -10,
    PageUp: 10,
  };
  if (key === 'Home') return 0;
  if (key === 'End') return 100;
  return key in step ? Math.min(100, Math.max(0, at + step[key]!)) : null;
}
