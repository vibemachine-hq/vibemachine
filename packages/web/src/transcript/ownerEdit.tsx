/**
 * Edit of the owner's last sent message (task VM-1415): the controller chat (and chats) provide which message may be
 * edited and what Edit does (the text goes back into the composer); the owner's bubble of that message shows Edit.
 * Elsewhere (the Run page) there is none.
 */
import { createContext, useContext, type ReactNode } from 'react';

export interface OwnerEdit {
  /** Input id of the message that may be edited now; null = none. */
  inputId: string | null;
  /** The message being edited right now (its bubble is marked). */
  editing: string | null;
  /** Starts editing: the message's text goes into the composer. */
  start: (inputId: string, text: string) => void;
}

const Ctx = createContext<OwnerEdit | null>(null);

export function OwnerEditProvider({ value, children }: { value: OwnerEdit; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useOwnerEdit(): OwnerEdit | null {
  return useContext(Ctx);
}
