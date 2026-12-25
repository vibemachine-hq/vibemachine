/**
 * When a form says what is missing (VM-2768): not while it opens, but once the field was left or after the first try
 * to save. The save button stays enabled; pressing it with a problem shows the first one and moves to its field.
 */
import { useRef, useState, type FocusEvent, type RefObject } from 'react';

export interface FormProblem {
  /** The `data-field` of the input it belongs to. */
  field: string;
  text: string;
}

/** The first problem to show: any one after a try, before it only one of a field that was left. */
export function shownProblem(
  problems: readonly FormProblem[],
  left: ReadonlySet<string>,
  tried: boolean,
): FormProblem | null {
  return problems.find((p) => tried || left.has(p.field)) ?? null;
}

export function useFormProblems<T extends HTMLElement = HTMLDivElement>(
  problems: readonly FormProblem[],
): {
  shown: FormProblem | null;
  /** Put on the element around the fields; they name themselves with `data-field`. */
  form: { ref: RefObject<T | null>; onBlur: (e: FocusEvent) => void };
  /** Runs `save` when nothing is missing, else shows the first problem and focuses its field. */
  attempt: (save: () => void) => void;
} {
  const ref = useRef<T>(null);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [tried, setTried] = useState(false);
  return {
    shown: shownProblem(problems, left, tried),
    form: {
      ref,
      onBlur: (e) => {
        const field = (e.target as HTMLElement).dataset.field;
        if (field && !left.has(field)) setLeft(new Set([...left, field]));
      },
    },
    attempt: (save) => {
      const first = problems[0];
      if (!first) return save();
      setTried(true);
      // After the render: the field may sit in a fold that opens with its problem.
      requestAnimationFrame(() => {
        const at = [...(ref.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [])];
        at.find((el) => el.dataset.field === first.field)?.focus();
      });
    },
  };
}
