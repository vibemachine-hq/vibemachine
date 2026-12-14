/**
 * Bulk actions on inbox items (task VM-933, design VM-928 `BulkBar` / `BulkConfirmDialog`): which selected items an
 * action applies to and how, and which it skips and why. Pure, so the master (`POST /inbox/bulk`), the confirmation
 * summary in the web inbox and `vibem inbox bulk --dry-run` agree on the counts.
 *
 * Safety rules: gated approvals and owner checks are never approved or accepted in bulk; they can only be resolved
 * (dismissed) in bulk with a reason. Proposals and blocked items are skipped by *Accept recommended*.
 */
import { isNegativeOption, REASON_MIN } from './inbox-reasons.js';
import type { InboxItem, InboxType } from './schemas/inbox.js';

export const INBOX_BULK_ACTIONS = ['acknowledge', 'accept_recommended', 'resolve', 'discuss'] as const;
export type InboxBulkAction = (typeof INBOX_BULK_ACTIONS)[number];

/** Most items one bulk call takes. */
export const INBOX_BULK_MAX = 200;

/** Labels of the actions (buttons, confirmation, CLI). */
export const INBOX_BULK_LABELS: Record<InboxBulkAction, string> = {
  acknowledge: 'Acknowledge',
  accept_recommended: 'Accept recommended',
  resolve: 'Resolve',
  discuss: 'Discuss together',
};

/** How an applied item is handled. */
export type InboxBulkHow = 'acknowledge' | 'answer' | 'resolve' | 'discuss';

export type InboxBulkStep =
  { outcome: 'apply'; how: InboxBulkHow; option: string | null } | { outcome: 'skip'; why: string };

export type BulkItem = Pick<
  InboxItem,
  'type' | 'status' | 'options' | 'default_option' | 'gate' | 'has_owner_value' | 'account_id'
> &
  Partial<Pick<InboxItem, 'recommended_option'>>;

/** Types *Acknowledge* takes: information that needs no decision (design VM-928: assumptions, info, health, digests). */
export const ACKNOWLEDGE_TYPES = [
  'assumption',
  'health',
  'digest',
  'report',
  'update',
] as const satisfies readonly InboxType[];
/** Types *Accept recommended* takes. */
export const ACCEPT_TYPES = ['question', 'decision', 'assumption'] as const satisfies readonly InboxType[];

/** Gated approvals and owner checks: never approved in bulk, resolved in bulk only with a reason. */
export function isProtected(item: Pick<InboxItem, 'type' | 'gate'>): boolean {
  return item.type === 'owner_task' || (item.type === 'approval' && !!item.gate);
}

/** The recommended answer bulk accepts: the asker's recommendation, else the default (design VM-928, question 4). */
export function bulkRecommended(item: BulkItem): string | null {
  const has = (k: string | null | undefined): k is string => !!k && item.options.some((o) => o.key === k);
  if (has(item.recommended_option)) return item.recommended_option;
  return has(item.default_option) ? item.default_option : null;
}

/** What `action` does with one item. `reason` is the one reason given for the whole selection (resolve). */
export function bulkStep(item: BulkItem, action: InboxBulkAction, reason?: string | null): InboxBulkStep {
  const skip = (why: string): InboxBulkStep => ({ outcome: 'skip', why });
  if (item.status === 'resolved') return skip('already resolved');
  switch (action) {
    case 'acknowledge': {
      if (item.status !== 'open') return skip('already answered by its default');
      if (item.type === 'health') return { outcome: 'apply', how: 'acknowledge', option: null };
      if (item.type === 'assumption') return { outcome: 'apply', how: 'answer', option: 'ok' };
      if (item.type === 'digest' || item.type === 'report') {
        return { outcome: 'apply', how: 'answer', option: bulkRecommended(item) ?? item.options[0]?.key ?? null };
      }
      if (item.type === 'update') return { outcome: 'apply', how: 'resolve', option: null };
      return skip('not information: answer it, accept the recommended answer or resolve it');
    }
    case 'accept_recommended': {
      if (item.type === 'approval') return skip('approvals are never accepted in bulk');
      if (item.type === 'owner_task') return skip('owner checks are never accepted in bulk');
      if (item.type === 'proposal' || item.type === 'blocked')
        return skip(`${item.type} items are answered one by one`);
      if (!(ACCEPT_TYPES as readonly string[]).includes(item.type)) return skip('not a question');
      if (item.status !== 'open') return skip('already answered by its default');
      if (item.has_owner_value || item.account_id) return skip('answered in the card');
      const option = bulkRecommended(item);
      if (!option) return skip('no recommended or default option');
      if (isNegativeOption(option)) return skip('the recommended answer says no: it needs a reason');
      return { outcome: 'apply', how: 'answer', option };
    }
    case 'resolve': {
      if (isProtected(item) && (reason ?? '').trim().length < REASON_MIN) {
        return skip(
          item.type === 'owner_task'
            ? 'owner checks are resolved in bulk only with a reason'
            : 'gated approvals are resolved in bulk only with a reason',
        );
      }
      return { outcome: 'apply', how: 'resolve', option: null };
    }
    case 'discuss': {
      if (item.status !== 'open') return skip('already answered by its default');
      return { outcome: 'apply', how: 'discuss', option: null };
    }
  }
}

export interface BulkSummaryRow {
  type: InboxType;
  apply: number;
  skip: number;
  /** The answer options the applied items get (`ok`, `b`, …), most common first. */
  options: string[];
  /** Why items were skipped (distinct). */
  why: string[];
}

export interface BulkSummary {
  action: InboxBulkAction;
  apply: number;
  skip: number;
  rows: BulkSummaryRow[];
}

/** Counts per type of what `action` would do with the selection (the confirmation before applying). */
export function bulkSummary(items: readonly BulkItem[], action: InboxBulkAction, reason?: string | null): BulkSummary {
  const rows = new Map<InboxType, BulkSummaryRow & { optionCounts: Map<string, number> }>();
  let apply = 0;
  let skip = 0;
  for (const item of items) {
    let row = rows.get(item.type);
    if (!row) {
      row = { type: item.type, apply: 0, skip: 0, options: [], why: [], optionCounts: new Map() };
      rows.set(item.type, row);
    }
    const step = bulkStep(item, action, reason);
    if (step.outcome === 'apply') {
      row.apply++;
      apply++;
      if (step.option) row.optionCounts.set(step.option, (row.optionCounts.get(step.option) ?? 0) + 1);
    } else {
      row.skip++;
      skip++;
      if (!row.why.includes(step.why)) row.why.push(step.why);
    }
  }
  return {
    action,
    apply,
    skip,
    rows: [...rows.values()]
      .map(({ optionCounts, ...r }) => ({
        ...r,
        options: [...optionCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k),
      }))
      .sort((a, b) => b.apply - a.apply || b.skip - a.skip || a.type.localeCompare(b.type)),
  };
}

/** How many selected items `action` applies to (the counts on the BulkBar buttons). */
export function bulkCount(items: readonly BulkItem[], action: InboxBulkAction, reason?: string | null): number {
  return items.filter((i) => bulkStep(i, action, reason).outcome === 'apply').length;
}
