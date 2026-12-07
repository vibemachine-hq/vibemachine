/**
 * The owner's notice about a duplicate a run cancelled (task VM-885, SPEC §12.1 `tasks.cancel_duplicate`): a low-urgency
 * `proposal` item with `dedup_key` `cancelled-duplicate:<status the task had>:<task id>`. Reopen puts the task back to
 * that status; Keep (also the outcome after a week) leaves it cancelled. It never goes stale: its task is cancelled by
 * design.
 */
export const DUPLICATE_NOTICE_PREFIX = 'cancelled-duplicate:';
export const DUPLICATE_NOTICE_KEEP = 'keep';
export const DUPLICATE_NOTICE_REOPEN = 'reopen';

export function isDuplicateNotice(item: { dedup_key?: string | null }): boolean {
  return item.dedup_key?.startsWith(DUPLICATE_NOTICE_PREFIX) ?? false;
}
