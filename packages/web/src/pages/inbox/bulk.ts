/**
 * Bulk selection in the inbox (task VM-933, design VM-928 `SelectMenu` / `BulkBar`): what the Select ▾ menu picks and
 * how the selection reads. Pure, so the bar and the tests share them; what an action does with each item is
 * `bulkStep` / `bulkSummary` from `@vibem/shared` (the master applies the same rules).
 */
import {
  bulkCount,
  bulkStep,
  INBOX_BULK_ACTIONS,
  inboxNeedsMe,
  type InboxBulkAction,
  type InboxItem,
  type InboxType,
} from '@vibem/shared';
import { itemIsFyi } from './grouping.js';

export type SelectItem = Pick<
  InboxItem,
  'id' | 'title' | 'type' | 'status' | 'options' | 'default_option' | 'gate' | 'has_owner_value' | 'account_id'
> &
  Partial<Pick<InboxItem, 'recommended_option' | 'stale_reason' | 'muted_until' | 'handled_by'>>;

export interface SelectChoice {
  key: string;
  label: string;
  ids: string[];
}

/** The Select ▾ menu: all visible, all FYI, with a recommended option, stale, then one entry per type present. */
export function selectChoices(items: readonly SelectItem[], typeLabel: (t: InboxType) => string): SelectChoice[] {
  const open = items.filter((i) => i.status === 'open');
  const out: SelectChoice[] = [
    { key: 'all', label: 'All visible', ids: open.map((i) => i.id) },
    { key: 'fyi', label: 'All FYI', ids: open.filter((i) => itemIsFyi(i)).map((i) => i.id) },
    {
      key: 'recommended',
      label: 'With a recommended option',
      // What Needs me's *Accept all recommended* takes (VM-2080): items of its queue (not stale, muted or handled).
      ids: open.filter((i) => inboxNeedsMe(i) && bulkCount([i], 'accept_recommended') > 0).map((i) => i.id),
    },
    { key: 'stale', label: 'Stale', ids: open.filter((i) => !!i.stale_reason).map((i) => i.id) },
  ];
  const types = [...new Set(open.map((i) => i.type))];
  for (const t of types) {
    out.push({ key: `type:${t}`, label: typeLabel(t), ids: open.filter((i) => i.type === t).map((i) => i.id) });
  }
  return out;
}

/** "3 Agent decisions · 2 Questions" — the selection per type, most first. */
export function selectionText(items: readonly Pick<InboxItem, 'type'>[], typeLabel: (t: InboxType) => string): string {
  const counts = new Map<InboxType, number>();
  for (const i of items) counts.set(i.type, (counts.get(i.type) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([t, n]) => `${n} ${typeLabel(t)}`)
    .join(' · ');
}

export interface BulkAnswer {
  id: string;
  title: string;
  /** The label of the option this item is answered with. */
  answer: string;
}

/**
 * The answer `action` gives each item of `type` (VM-2656). Option keys and labels belong to an item: `a` is another
 * answer on every question, so what the owner confirms is read item by item, never by key.
 */
export function bulkAnswers(
  items: readonly SelectItem[],
  action: InboxBulkAction,
  type: InboxType,
  reason?: string | null,
): BulkAnswer[] {
  return items.flatMap((i) => {
    if (i.type !== type) return [];
    const step = bulkStep(i, action, reason);
    if (step.outcome !== 'apply' || !step.option) return [];
    const answer = i.options.find((o) => o.key === step.option)?.label ?? step.option;
    return [{ id: i.id, title: i.title, answer }];
  });
}

/** The count on each action button of the bar (resolve counts protected items too: its dialog asks for the reason). */
export function actionCounts(items: readonly SelectItem[]): Record<InboxBulkAction, number> {
  const out = {} as Record<InboxBulkAction, number>;
  for (const a of INBOX_BULK_ACTIONS) out[a] = bulkCount(items, a, a === 'resolve' ? 'x'.repeat(20) : null);
  return out;
}

/** Whether a group head's checkbox is checked, mixed or empty for its visible open cards. */
export function checkState(ids: readonly string[], selected: ReadonlySet<string>): 'all' | 'some' | 'none' {
  if (!ids.length) return 'none';
  const n = ids.filter((id) => selected.has(id)).length;
  return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
}

/** A short result line: "10 applied · 1 skipped · 1 failed". */
export function resultText(r: { applied: number; skipped: number; failed: number; dry_run?: boolean }): string {
  const parts = [`${r.applied} applied`];
  if (r.skipped) parts.push(`${r.skipped} skipped`);
  if (r.failed) parts.push(`${r.failed} failed`);
  return parts.join(' · ');
}
