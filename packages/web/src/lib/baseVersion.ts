/**
 * The version an edit started from (VM-2550). Live events refetch an open editor's entity, so its newest version is no
 * proof that the owner saw it: a save sends the version the text is based on, and a change made elsewhere is refused
 * (409) instead of overwritten. The refusal is shown once; saving again then replaces that version knowingly.
 */
import { useState } from 'react';
import { conflictVersion, errorMessage } from './api.js';

/** The base after a render: an editor without edits shows the loaded version, one with edits keeps its base. */
export function nextBase(base: number | undefined, loaded: number | undefined, dirty: boolean): number | undefined {
  return dirty && base !== undefined ? base : loaded;
}

/** The other way on in a dialog, which has Cancel instead of Discard (VM-2578). */
export const REOPEN_WAY = 'Cancel and open Edit again to see that version';

/** A failed save in words: a conflict says what the two ways on do. */
export function saveErrorText(err: unknown, way = 'Discard shows that version'): string {
  const now = conflictVersion(err);
  return now === null
    ? errorMessage(err)
    : `Not saved: changed elsewhere to v${now} while you edited. ${way}, Save again replaces it.`;
}

/** `kept`: the base of edits that come back from a draft (VM-2685). */
export function useBaseVersion(loaded: number | undefined, dirty: boolean, kept?: number) {
  const [base, setBase] = useState(kept ?? loaded);
  const version = nextBase(base, loaded, dirty);
  if (version !== base) setBase(version);
  return {
    version,
    /** After a successful save: later edits are based on what was saved. */
    saved: (v: number) => setBase(v),
    /** After a failed save: a version conflict names the version the next save replaces. */
    failed: (err: unknown) => {
      const now = conflictVersion(err);
      if (now !== null) setBase(now);
    },
  };
}
