/**
 * The edit of the owner's last sent message (VM-1415) and where it waits (VM-2618): a draft of its own per message
 * (`edit:<input id>`), so the unsent text of the chat stays in the chat's draft. An edit goes on when the page is opened
 * again; Cancel then shows the unsent text.
 */
import { type DraftKV, readDraft } from '../../ui/drafts.js';

export interface MessageEdit {
  inputId: string;
  text: string;
}

export const editDraft = (inputId: string): string => `edit:${inputId}`;

/**
 * The edit to show once `editableId` is known to be the message that can be edited: the one under way, else the kept one
 * of that message. An edit of another message whose draft is gone was sent meanwhile (from the page left before).
 */
export function currentEdit(edit: MessageEdit | null, editableId: string | null, kv?: DraftKV): MessageEdit | null {
  if (!editableId || edit?.inputId === editableId) return edit;
  if (edit && readDraft(editDraft(edit.inputId), kv)) return edit;
  const text = readDraft(editDraft(editableId), kv);
  return text ? { inputId: editableId, text } : null;
}
