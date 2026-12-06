/**
 * The discuss panel's data (task VM-932, design VM-928 `DiscussPanel`, `SuggestedAnswer`, `SuggestionStrip`): the
 * item's thread as a conversation with its controller, who that controller is, and the suggested answer. Pure, so the
 * panel, the card strip and the tests share them.
 */
import type { InboxItem, InboxMessage } from '@vibem/shared';
import { letterOf } from './answers.js';

/** "Shop controller" for a project item, "Global controller" for a global one. */
export function controllerName(projectName: string | null): string {
  return projectName ? `${projectName} controller` : 'Global controller';
}

/** Whether the owner already asked the controller to discuss the item (the thread holds the request, task 79). */
export function isDiscussed(item: Pick<InboxItem, 'thread'>): boolean {
  return item.thread.some((m) => m.text.startsWith('Discussion requested with'));
}

export type ThreadEntry =
  | { kind: 'sent'; at: string; text: string }
  | { kind: 'you'; at: string; text: string }
  | { kind: 'controller'; at: string; text: string; by: string }
  | { kind: 'note'; at: string; text: string };

/** The thread as the panel shows it: the card sent, your messages, the controller's, and small notes for the rest. */
export function threadView(thread: readonly InboxMessage[], name: string): ThreadEntry[] {
  return thread.map((m): ThreadEntry => {
    if (m.text.startsWith('Discussion requested with'))
      return { kind: 'sent', at: m.at, text: `Card sent to the ${name}` };
    if (m.by === 'owner') return { kind: 'you', at: m.at, text: m.text };
    if (m.by.startsWith('controller:') && !m.text.startsWith('Suggested answer')) {
      return { kind: 'controller', at: m.at, text: m.text, by: name };
    }
    return { kind: 'note', at: m.at, text: m.text };
  });
}

/** Since the last message the controller has not replied (the panel then shows that it is waiting for one). */
export function awaitingReply(thread: readonly InboxMessage[]): boolean {
  for (let i = thread.length - 1; i >= 0; i--) {
    const m = thread[i]!;
    if (m.by.startsWith('controller:')) return false;
    if (m.by === 'owner' && !m.text.startsWith('Suggested answer ignored')) return true;
    if (m.text.startsWith('Discussion request failed') || m.text.startsWith('Not delivered')) return false;
  }
  return false;
}

export interface SuggestionView {
  option: string | null;
  /** "A" for lettered options; null for a text-only suggestion. */
  letter: string | null;
  label: string | null;
  text: string | null;
  recommended: boolean;
  /** "Apply A with the note", "Apply A", "Apply the answer". */
  apply: string;
  /** The answered row's label: "A · Vault secret per environment". */
  answerLabel: string;
}

/** The open item's suggestion as the strip and the panel show it; null when there is none or the item is closed. */
export function suggestionView(
  item: Pick<InboxItem, 'status' | 'options' | 'default_option'> &
    Partial<Pick<InboxItem, 'suggestion' | 'recommended_option'>>,
): SuggestionView | null {
  const s = item.suggestion;
  if (!s || item.status !== 'open') return null;
  const i = s.option ? item.options.findIndex((o) => o.key === s.option) : -1;
  if (s.option && i < 0) return null;
  const label = i >= 0 ? item.options[i]!.label : null;
  const letter = i >= 0 ? (item.options.length > 1 ? letterOf(i) : null) : null;
  const recommended = !!s.option && s.option === (item.recommended_option ?? item.default_option);
  const name = letter ?? label;
  return {
    option: s.option,
    letter,
    label,
    text: s.text,
    recommended,
    apply: name ? `Apply ${name}${s.text ? ' with the note' : ''}` : 'Apply the answer',
    answerLabel: letter && label ? `${letter} · ${label}` : (label ?? 'the suggested answer'),
  };
}
