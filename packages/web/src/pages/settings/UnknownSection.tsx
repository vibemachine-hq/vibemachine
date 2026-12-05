/**
 * Unknown settings section (VM-413): `/settings/nope` or `?section=nope` is replaced by the section actually shown, so
 * the URL never disagrees with the page, and the page says the link was stale instead of silently showing General.
 */
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Note } from '../../ui/kit.js';

interface UnknownState {
  unknownSection?: string;
}

/** Replaces the current URL with `to` (history entry kept) and remembers the unknown name for the note. */
export function useFixUnknownSection(unknown: string | null, to: { pathname: string; search: string }): void {
  const navigate = useNavigate();
  const { pathname, search } = to;
  useEffect(() => {
    if (!unknown) return;
    void navigate({ pathname, search }, { replace: true, state: { unknownSection: unknown } satisfies UnknownState });
  }, [unknown, pathname, search, navigate]);
}

/** The note shown after the replacement (until the next navigation). */
export function UnknownSectionNote({ shown }: { shown: string }) {
  const state = useLocation().state as UnknownState | null;
  if (!state?.unknownSection) return null;
  return (
    <div role="status" className="rounded-lg border border-dashed border-bd bg-s1">
      <Note>
        There is no settings section “<span className="font-mono text-[12px] break-all">{state.unknownSection}</span>”;
        showing {shown}.
      </Note>
    </div>
  );
}
