/**
 * Closing a form with unsaved input asks first (VM-2529): Escape, a click beside the dialog, ✕ and Cancel all go
 * through `requestClose`; with nothing changed it closes at once.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Dialog } from './controls.js';

export function useDiscardGuard({
  dirty,
  what,
  onClose,
}: {
  /** Whether closing now would lose input. */
  dirty: boolean;
  /** What is lost, for the question: 'new task', 'changes to SHO-2'. */
  what: string;
  onClose: () => void;
}): {
  /** Stable across renders: a window key listener stays registered before the question's own. */
  requestClose: () => void;
  /** Render it outside the `<form>` element (inside or beside the modal's root). */
  question: ReactNode;
} {
  const [asking, setAsking] = useState(false);
  const latest = useRef({ dirty, onClose });
  useEffect(() => {
    latest.current = { dirty, onClose };
  });
  const requestClose = useCallback(() => {
    if (latest.current.dirty) setAsking(true);
    else latest.current.onClose();
  }, []);
  const keep = useCallback(() => setAsking(false), []);
  return {
    requestClose,
    question: asking ? <DiscardQuestion what={what} onKeep={keep} onDiscard={onClose} /> : null,
  };
}

/** The question itself; Escape, ✕ and a click beside it keep the input. */
export function DiscardQuestion({
  what,
  onKeep,
  onDiscard,
}: {
  what: string;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  return (
    <Dialog
      title={`Discard ${what}?`}
      onClose={onKeep}
      actions={
        <>
          <Button onClick={onKeep}>Keep editing</Button>
          <Button kind="danger" onClick={onDiscard}>
            Discard
          </Button>
        </>
      }
    >
      <p>What you entered is not saved and will be lost.</p>
    </Dialog>
  );
}
