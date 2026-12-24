/**
 * Unsaved edits of a node card with a save bar of its own (Resources, Settings; VM-2594): setting key → the control's
 * text (null = back to the default). The node page shows one tab at a time, so they are kept like the settings' edits
 * (`useTabDraft`): another tab, another page or a reload loses nothing, closing the tab asks first.
 */
import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import { readTabJson, useTabDraft, writeTabDraft } from '../ui/drafts.js';

export type NodeDrafts = Record<string, string | null>;

const toText = (d: NodeDrafts): string | null => (Object.keys(d).length ? JSON.stringify(d) : null);

/** The edits left after `sent` was saved: those typed meanwhile, also on a key that was sent. */
export function withoutSaved(drafts: NodeDrafts, sent: NodeDrafts): NodeDrafts {
  return Object.fromEntries(Object.entries(drafts).filter(([k, text]) => sent[k] !== text));
}

/** The edits of `keys`: what a save of these settings settles. */
export function draftsOf(drafts: NodeDrafts, keys: readonly string[]): NodeDrafts {
  return Object.fromEntries(Object.entries(drafts).filter(([k]) => keys.includes(k)));
}

/** Use it with `key={node.id}`; `saved` belongs in the mutation's own `onSuccess`: the tab may be left meanwhile. */
export function useNodeDrafts(
  card: 'resources' | 'settings',
  nodeId: string,
): [NodeDrafts, Dispatch<SetStateAction<NodeDrafts>>, (sent: NodeDrafts) => void] {
  const scope = `node-${card}:${nodeId}`;
  const [drafts, setDrafts] = useState<NodeDrafts>(() => readTabJson<NodeDrafts>(scope) ?? {});
  useTabDraft(scope, toText(drafts));
  const saved = useCallback(
    (sent: NodeDrafts) => {
      writeTabDraft(scope, toText(withoutSaved(readTabJson<NodeDrafts>(scope) ?? {}, sent)));
      setDrafts((d) => withoutSaved(d, sent));
    },
    [scope],
  );
  return [drafts, setDrafts, saved];
}
