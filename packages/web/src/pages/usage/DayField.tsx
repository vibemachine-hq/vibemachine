/**
 * A day of the custom period (VM-2549). While it has the focus the field shows what is being typed, not the page's
 * period: that one lives in the URL, which follows a moment later, and writing the old day back after each key ended the
 * browser's half-typed month, day or year.
 */
import { useEffect, useRef, useState } from 'react';

/** How long after the last key the period follows while the field keeps the focus. */
const PAUSE_MS = 700;

/** The day to take over from the field's text: null while it is incomplete (also a year half typed) or unchanged. */
export function typedDay(text: string, current: string): string | null {
  return /^[2-9]\d{3}-\d{2}-\d{2}$/.test(text) && text !== current ? text : null;
}

export function DayField({
  label,
  value,
  min,
  max,
  onDay,
}: {
  label: string;
  /** The period's day, `2026-11-05`. */
  value: string;
  min?: string;
  max?: string;
  onDay: (day: string) => void;
}) {
  // null = not being edited. An empty text (a date with a part missing) is kept too: writing the last whole one back
  // would undo the typing.
  const [draft, setDraft] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const commit = (text: string) => {
    clearTimeout(timer.current);
    const day = typedDay(text, value);
    if (day) onDay(day);
  };
  return (
    <input
      type="date"
      aria-label={label}
      value={draft ?? value}
      min={min}
      max={max}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => commit(text), PAUSE_MS);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit(e.currentTarget.value);
      }}
      onBlur={(e) => {
        commit(e.target.value);
        setDraft(null);
      }}
      className="h-8 min-w-0 rounded-md border border-bd bg-s1 px-2 font-mono text-[12px] text-tx max-md:h-11"
    />
  );
}
