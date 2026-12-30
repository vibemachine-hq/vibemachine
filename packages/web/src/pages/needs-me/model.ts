/**
 * The 'Needs me' screen's pure parts (task VM-1752): the filter groups, where an item and what it blocks open, and the
 * accept-all summary. The queue, its order and accept-all's rules come from the master (`GET /needs-me`, shared
 * `needs-me.ts`).
 */
import { acceptAllIds, type NeedsMeBlock, type NeedsMeItem } from '@vibem/shared';

export const needsMeKey = ['needs-me'] as const;

export const NEEDS_ME_GROUPS = ['all', 'answer', 'checks', 'chat', 'health'] as const;
export type NeedsMeGroup = (typeof NEEDS_ME_GROUPS)[number];

export const NEEDS_ME_GROUP_LABELS: Record<NeedsMeGroup, string> = {
  all: 'All',
  answer: 'Questions',
  checks: 'Approvals & checks',
  chat: 'Chat requests',
  health: 'Health',
};

/** The filter group of an item. */
export function groupOf(item: Pick<NeedsMeItem, 'source' | 'kind'>): Exclude<NeedsMeGroup, 'all'> {
  if (item.source === 'chat_request') return 'chat';
  if (item.kind === 'approval' || item.kind === 'owner_task') return 'checks';
  if (item.kind === 'health' || item.kind === 'node' || item.kind === 'limit') return 'health';
  return 'answer';
}

export function inGroup(item: Pick<NeedsMeItem, 'source' | 'kind'>, group: NeedsMeGroup): boolean {
  return group === 'all' || groupOf(item) === group;
}

/** Items per group (the chips' counts). */
export function groupCounts(items: readonly Pick<NeedsMeItem, 'source' | 'kind'>[]): Record<NeedsMeGroup, number> {
  const out: Record<NeedsMeGroup, number> = { all: items.length, answer: 0, checks: 0, chat: 0, health: 0 };
  for (const i of items) out[groupOf(i)]++;
  return out;
}

export function parseGroup(raw: string | null): NeedsMeGroup {
  return (NEEDS_ME_GROUPS as readonly string[]).includes(raw ?? '') ? (raw as NeedsMeGroup) : 'all';
}

type Proj = NeedsMeItem['project'];

/** The project filter's value for items without a project. */
export const GLOBAL_PROJECT = 'global';

/** The project filter's value of an item: its slug, `global` for global items. */
export function projectKey(item: Pick<NeedsMeItem, 'project'>): string {
  return item.project?.slug ?? GLOBAL_PROJECT;
}

/** Whether an item is in the project filter (null = every project). */
export function inProject(item: Pick<NeedsMeItem, 'project'>, slug: string | null): boolean {
  return !slug || projectKey(item) === slug;
}

/** The projects of the queue for the filter, by name; global items as "Global". */
export function projectsOf(items: readonly Pick<NeedsMeItem, 'project'>[]): { slug: string; name: string }[] {
  const out = new Map<string, string>();
  for (const i of items) out.set(projectKey(i), i.project?.name ?? 'Global');
  return [...out.entries()].map(([slug, name]) => ({ slug, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The filter's options: the queue's projects plus the picked one when nothing of it waits any more (VM-2670) — without
 * its option the select would show "Every project" over a list still filtered by it. `name` = the picked project's
 * name when known, else its slug stands in.
 */
export function filterProjects(
  items: readonly Pick<NeedsMeItem, 'project'>[],
  picked: string | null,
  name?: string,
): { slug: string; name: string }[] {
  const out = projectsOf(items);
  if (!picked || out.some((p) => p.slug === picked)) return out;
  out.push({ slug: picked, name: picked === GLOBAL_PROJECT ? 'Global' : (name ?? picked) });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function projectBase(project: Proj): string | null {
  if (!project || project.internal) return null;
  return `/projects/${encodeURIComponent(project.slug)}`;
}

/** Where an item opens in full: its inbox card, or the chat it was asked in. */
export function itemHref(item: Pick<NeedsMeItem, 'source' | 'id' | 'project' | 'blocks'>): string {
  if (item.source === 'inbox') return `/inbox?item=${encodeURIComponent(item.id)}`;
  const session = item.blocks.find((b) => b.type === 'session');
  return session ? (blockHref(session, item.project) ?? '/controller') : '/controller';
}

/** Where a blocked thing opens; null = nowhere to go. */
export function blockHref(block: NeedsMeBlock, project: Proj): string | null {
  const base = projectBase(project);
  if (block.type === 'node') return `/nodes/${encodeURIComponent(block.id)}`;
  if (project?.internal && (block.type === 'session' || block.type === 'run')) return '/controller';
  if (!base) return null;
  switch (block.type) {
    case 'task':
      return `${base}/board?task=${encodeURIComponent(block.id)}`;
    case 'session':
      return block.mode === 'chat' ? `${base}/chats/${encodeURIComponent(block.id)}` : `${base}/controller`;
    case 'run':
      return `${base}/runs/${encodeURIComponent(block.id)}`;
    case 'project':
      return `${base}/board`;
  }
  return null;
}

/** The ids accept-all sends among the shown items, and how many shown items it leaves for one-by-one answers. */
export function acceptPlan(items: readonly NeedsMeItem[]): { ids: string[]; left: number } {
  const ids = acceptAllIds(items);
  return { ids, left: items.length - ids.length };
}

/** A row of the queue: one item, or the open owner checks of one place (task VM-3124). */
export type NeedsMeRow =
  | { kind: 'item'; item: NeedsMeItem }
  | { kind: 'session'; key: string; place: string; minutes: number; items: NeedsMeItem[] };

/**
 * The queue with the owner checks of one device, site or place gathered where the first of them stands, in the queue's
 * order. A place with one check stays a plain card. `minutes` = the known durations added up.
 */
export function checkSessions(items: readonly NeedsMeItem[]): NeedsMeRow[] {
  const byPlace = new Map<string, NeedsMeItem[]>();
  for (const item of items) {
    const key = item.inbox?.owner_check?.session;
    if (key) byPlace.set(key, [...(byPlace.get(key) ?? []), item]);
  }
  const rows: NeedsMeRow[] = [];
  for (const item of items) {
    const check = item.inbox?.owner_check;
    const same = check?.session ? byPlace.get(check.session)! : [];
    if (same.length < 2) rows.push({ kind: 'item', item });
    else if (same[0] === item) {
      const minutes = same.reduce((sum, i) => sum + (i.inbox?.owner_check?.minutes ?? 0), 0);
      rows.push({ kind: 'session', key: check!.session!, place: check!.place ?? '', minutes, items: same });
    }
  }
  return rows;
}

/** A confirmation shown in one card with others of its kind (VM-3125). */
export const isBatched = (item: NeedsMeItem): boolean => item.inbox?.gate === 'confirm' && !!item.inbox.group_key;

/** The queue's cards: an item each, those of one batch together at the place of the first. */
export function needsMeRows(items: readonly NeedsMeItem[]): [NeedsMeItem, ...NeedsMeItem[]][] {
  const rows: [NeedsMeItem, ...NeedsMeItem[]][] = [];
  const batches = new Map<string, [NeedsMeItem, ...NeedsMeItem[]]>();
  for (const item of items) {
    const group = isBatched(item) ? item.inbox!.group_key! : null;
    const seen = group ? batches.get(group) : undefined;
    if (seen) {
      seen.push(item);
      continue;
    }
    const row: [NeedsMeItem, ...NeedsMeItem[]] = [item];
    rows.push(row);
    if (group) batches.set(group, row);
  }
  return rows;
}
