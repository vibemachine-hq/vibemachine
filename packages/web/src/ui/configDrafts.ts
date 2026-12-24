/**
 * Config edits a save has stored (VM-2647). The answer may arrive when the page that sent them is closed, or when it was
 * left and opened again: the kept draft and every open editor of the scope lose those edits; anything else stays.
 */
import { draftFromJson, draftToJson, type PendingEdit } from './config.js';
import { readTabDraft, writeTabDraft } from './drafts.js';

type Edits = ReadonlyMap<string, PendingEdit>;

const editors = new Set<{ scope: string; drop: (sent: Edits) => void }>();

/** An open editor of `scope`; `drop` hears of stored edits. Returns the way out. */
export function registerEditor(scope: string, drop: (sent: Edits) => void): () => void {
  const editor = { scope, drop };
  editors.add(editor);
  return () => void editors.delete(editor);
}

/** The edits still to save once `sent` is stored: a key edited again since then stays. The same map when none left. */
export function withoutSaved(pending: Map<string, PendingEdit>, sent: Edits): Map<string, PendingEdit> {
  const saved = [...sent].filter(([path, e]) => JSON.stringify(pending.get(path)) === JSON.stringify(e));
  if (saved.length === 0) return pending;
  const next = new Map(pending);
  for (const [path] of saved) next.delete(path);
  return next;
}

/** Takes stored edits out of the scope's kept draft. */
export function dropSavedDraft(scope: string | undefined, sent: Edits): void {
  const draft = draftFromJson(readTabDraft(scope));
  const left = withoutSaved(draft, sent);
  if (left !== draft) writeTabDraft(scope, draftToJson(left));
}

/** Takes stored edits out of the scope's kept draft and of its open editors. */
export function dropSavedEdits(scope: string, sent: Edits): void {
  dropSavedDraft(scope, sent);
  for (const e of editors) if (e.scope === scope) e.drop(sent);
}
