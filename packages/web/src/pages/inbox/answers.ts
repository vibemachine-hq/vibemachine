/**
 * One-click answers on inbox cards (task VM-930, design VM-928 `OptionButton`, `AutoAnswerHint`, `AnsweredRow`): which
 * answer controls a card carries, which option is recommended, the auto-answer line and the keyboard rules. Pure, so
 * the card, the keyboard handler and the tests share them.
 */
import { isNegativeOption, type InboxItem, type UiMode } from '@vibem/shared';
import { inText } from './grouping.js';

/** How long an answer is held before it is sent (design VM-928, open question 3: undo = delayed send). */
export const UNDO_MS = 5_000;
/** Gated approvals and owner checks answered by keyboard need the key twice within this time. */
export const DOUBLE_KEY_MS = 2_000;

/** Options that say yes on two-way cards (approvals, owner checks, agent decisions, controller requests). */
const POSITIVE = new Set(['approve', 'done', 'ok', 'accept', 'read']);

export { isNegativeOption };
export function isPositiveOption(key: string): boolean {
  return POSITIVE.has(key);
}

/** "A", "B", … for the n-th option. */
export function letterOf(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

export interface AnswerControl {
  key: string;
  /** The label on the button; negative options end in "…" (they open the ReasonDialog). */
  label: string;
  /** The option's own label (for the answered row and the toast). */
  plain: string;
  hint: string | null;
  tone: 'option' | 'positive' | 'negative';
  /** "A", "B", …; empty for a lone option ("A OK" read like a typo). */
  letter: string;
  recommended: boolean;
  /** The default, marked apart only when the recommendation is another option. */
  isDefault: boolean;
}

export interface CardControls {
  /** `options`: lettered option buttons; `pair`: yes / no buttons; `words`: only a text answer (in the card). */
  layout: 'options' | 'pair' | 'words' | 'none';
  controls: AnswerControl[];
}

export type ControlsItem = Pick<
  InboxItem,
  'status' | 'type' | 'options' | 'default_option' | 'has_owner_value' | 'account_id' | 'gate'
> &
  Partial<Pick<InboxItem, 'recommended_option'>>;

/** The option drawn as recommended: the asker's recommendation, else the default (design VM-928, question 4). */
export function recommendedOf(item: Pick<InboxItem, 'options' | 'default_option'> & Partial<ControlsItem>) {
  const has = (k: string | null | undefined): k is string => !!k && item.options.some((o) => o.key === k);
  if (has(item.recommended_option)) return item.recommended_option;
  return has(item.default_option) ? item.default_option : null;
}

/** Item types whose cards keep their own actions (Got it, Update all, node options, Mark read in the bundle). */
const OWN_ACTIONS = new Set<InboxItem['type']>(['health', 'node', 'digest', 'report', 'update']);

/** The answer controls of an open card in the list. */
export function cardControls(item: ControlsItem): CardControls {
  if (item.status !== 'open' || OWN_ACTIONS.has(item.type)) return { layout: 'none', controls: [] };
  // Secrets, re-logins and a design's variants (Pick per variant column) are answered in the expanded card.
  if (item.has_owner_value || item.account_id || item.options.some((o) => o.key.startsWith('pick:'))) {
    return { layout: 'none', controls: [] };
  }
  if (item.options.length === 0) return { layout: 'words', controls: [] };
  const recommended = recommendedOf(item);
  const twoWay =
    item.options.length <= 3 &&
    item.options.every((o) => isPositiveOption(o.key) || isNegativeOption(o.key)) &&
    item.options.some((o) => isNegativeOption(o.key));
  const controls = item.options.map((o, i): AnswerControl => {
    const tone = isNegativeOption(o.key) ? 'negative' : twoWay && isPositiveOption(o.key) ? 'positive' : 'option';
    return {
      key: o.key,
      label: tone === 'negative' && !o.label.endsWith('…') ? `${o.label}…` : o.label,
      plain: o.label,
      hint: o.description ?? null,
      tone,
      letter: item.options.length > 1 ? letterOf(i) : '',
      recommended: !twoWay && o.key === recommended,
      isDefault: !twoWay && o.key === item.default_option && o.key !== recommended,
    };
  });
  return { layout: twoWay ? 'pair' : 'options', controls };
}

/** "A · Vault secret per environment" (lettered options) or "Approve" (two-way cards). */
export function answerLabel(controls: CardControls, key: string): string {
  const c = controls.controls.find((x) => x.key === key);
  if (!c) return key;
  return controls.layout === 'options' && c.letter ? `${c.letter} · ${c.plain}` : c.plain;
}

/** Answers to these by keyboard need the key twice: nothing confirms them otherwise (design VM-928). */
export function needsDoubleKey(item: Pick<InboxItem, 'type' | 'gate'>): boolean {
  return item.type === 'owner_task' || (item.type === 'approval' && !!item.gate);
}

export interface AutoAnswerHint {
  text: string;
  /** Under an hour: yellow and bold. */
  soon: boolean;
  /**
   * A rule, the same on every card of its kind ("Approvals never auto-answer", "No default · waits for you"), not a
   * deadline: simple mode shows it on demand, as the clock's tooltip (VM-2202).
   */
  rule?: true;
}

/**
 * The foot line of a card: what applies on its own and when ("A · auto-answers in 38 min"; the letter says which,
 * the option itself carries "Recommended" or "default", VM-2759). Simple mode (VM-2202) words the rest plainly:
 * "OK'd automatically in …", "Waits for you".
 */
export function autoAnswerHint(
  item: Pick<InboxItem, 'status' | 'type' | 'options' | 'default_option' | 'auto_resolve_at'>,
  now = Date.now(),
  mode: UiMode = 'expert',
): AutoAnswerHint | null {
  const simple = mode === 'simple';
  if (item.status !== 'open') return null;
  if (item.type === 'approval') return { text: 'Approvals never auto-answer', soon: false, rule: true };
  if (item.type === 'owner_task') return null;
  const at = item.auto_resolve_at;
  if (!at) {
    return item.options.length && !item.default_option
      ? { text: simple ? 'Waits for you' : 'No default · waits for you', soon: false, rule: true }
      : null;
  }
  const soon = Date.parse(at) - now < 3_600_000;
  if (item.type === 'assumption') {
    return { text: `${simple ? "OK'd automatically" : 'confirms itself'} in ${inText(at, now)}`, soon };
  }
  const i = item.options.findIndex((o) => o.key === item.default_option);
  if (i < 0) return { text: `resolves itself in ${inText(at, now)}`, soon };
  const which = item.options.length > 1 ? `${letterOf(i)} · ` : '';
  return { text: `${which}auto-answers in ${inText(at, now)}`, soon };
}

/** Whether a key press should be left to the page (a text field, a dialog, a modifier). */
export function ignoresKey(e: Pick<KeyboardEvent, 'ctrlKey' | 'metaKey' | 'altKey' | 'target'>): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  const t = e.target as HTMLElement | null;
  if (!t || typeof t.closest !== 'function') return false;
  if (t.isContentEditable) return true;
  return !!t.closest('input,textarea,select,[role="dialog"],[contenteditable="true"]');
}
