import { chatDayLabel } from './format.js';

/** Centered day separator between messages of different days (task VM-72). */
export function DayDivider({ at, now = Date.now() }: { at: string; now?: number }) {
  return (
    <div role="separator" aria-label={chatDayLabel(at, now)} className="flex items-center gap-3 py-1.5">
      <span className="h-px flex-1 bg-bd" aria-hidden="true" />
      <span className="text-[11px] font-semibold text-tx3">{chatDayLabel(at, now)}</span>
      <span className="h-px flex-1 bg-bd" aria-hidden="true" />
    </div>
  );
}
