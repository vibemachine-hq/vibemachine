/**
 * The chat's composer text for widget answers (task VM-1417): answering a chat request window while text is typed in
 * the composer sends that text with the answer as the owner's note, and the composer is cleared. The controller chat
 * (and chats) provide it; elsewhere (the Run page) there is no composer note.
 */
import { createContext, useContext, type ReactNode } from 'react';

export interface ComposerNote {
  /** The composer's text right now. */
  text: string;
  /** Empties the composer once the note went with an answer. */
  clear: () => void;
}

const Ctx = createContext<ComposerNote | null>(null);

export function ComposerNoteProvider({ value, children }: { value: ComposerNote; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useComposerNote(): ComposerNote | null {
  return useContext(Ctx);
}
