/**
 * Negative answers (task VM-931, design VM-928 `ReasonDialog`): options that say no — decline, reject, failed, change,
 * request changes, discard — need a reason. The UI asks for it in a dialog (at least `REASON_MIN` characters); the
 * master puts it into the item's thread and notes it on the linked tasks.
 */

/** Option keys that say no. A design's "Request changes to <variant>" is `changes:<variant>`. */
export const NEGATIVE_OPTION_KEYS = ['reject', 'failed', 'declined', 'change', 'changes', 'discard'] as const;

/** The shortest reason the dialog accepts. */
export const REASON_MIN = 20;

export function isNegativeOption(key: string | null | undefined): boolean {
  if (!key) return false;
  return (NEGATIVE_OPTION_KEYS as readonly string[]).includes(key) || key.startsWith('changes:');
}
