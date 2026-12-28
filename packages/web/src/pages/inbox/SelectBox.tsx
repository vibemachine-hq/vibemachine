/** The checkbox of a row in selection mode (Inbox, board). */
import { useEffect, useRef } from 'react';

/** A selection checkbox (20 px; the label names what it selects). `mixed` for a head with some cards selected. */
export function SelectBox({
  state,
  label,
  onChange,
}: {
  state: 'all' | 'some' | 'none';
  label: string;
  /** `shift`: Shift was held (a range, VM-2825). */
  onChange: (on: boolean, shift: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const shift = useRef(false);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'some';
  }, [state]);
  return (
    <label
      className="grid size-8 shrink-0 cursor-pointer place-items-center max-md:size-11"
      data-testid="bulk-check"
      onMouseDown={(e) => {
        shift.current = e.shiftKey;
        // Shift-click would select the text between the two rows.
        if (e.shiftKey) e.preventDefault();
      }}
      onKeyDown={(e) => (shift.current = e.shiftKey)}
    >
      <input
        ref={ref}
        type="checkbox"
        aria-label={label}
        checked={state === 'all'}
        onChange={() => {
          onChange(state !== 'all', shift.current);
          shift.current = false;
        }}
        className="size-[18px] cursor-pointer accent-[var(--ac)]"
      />
    </label>
  );
}
