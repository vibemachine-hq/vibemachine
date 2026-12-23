/**
 * What the owner typed or picked in a pending request window (VM-2653), kept like the composer's text (`ui/drafts.ts`):
 * the transcript unmounts rows out of view, and the page may be left or reloaded. Text and picks go to the draft
 * `request:<id>` as JSON on every change (nothing is left to save on unmount), chosen files to the attachment store
 * under the same target. An answer or a dismissal drops both, as does a card shown after it was resolved elsewhere.
 * Secret and login windows keep nothing on purpose: their values never go to browser storage.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { dropDraft, hasDraft, idbStore, readDraft, writeDraft, type DraftAttachmentStore } from '../ui/drafts.js';

export const requestDraftTarget = (requestId: string): string => `request:${requestId}`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `saved` in the shape of `initial`: keys and types the window does not know keep their starting value. */
export function restored<T>(initial: T, saved: unknown): T {
  if (isObject(initial)) {
    if (!isObject(saved)) return initial;
    return Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [k, Object.hasOwn(saved, k) ? restored(v, saved[k]) : v]),
    ) as T;
  }
  if (Array.isArray(initial)) {
    return Array.isArray(saved) && saved.every((v) => typeof v === 'string') ? (saved as T) : initial;
  }
  // An empty plan field (null) may have been filled in.
  if (initial === null) return typeof saved === 'string' || typeof saved === 'boolean' ? (saved as T) : initial;
  return typeof saved === typeof initial ? (saved as T) : initial;
}

/** The kept state of a request's window, else its starting state. */
export function readRequestDraft<T>(requestId: string, initial: T): T {
  const text = readDraft(requestDraftTarget(requestId));
  if (!text) return initial;
  try {
    return restored(initial, JSON.parse(text));
  } catch {
    return initial;
  }
}

/** Keeps the state of a request's window; its starting state is no draft. */
export function writeRequestDraft<T>(requestId: string, initial: T, state: T): void {
  const text = JSON.stringify(state);
  writeDraft(requestDraftTarget(requestId), text === JSON.stringify(initial) ? '' : text);
}

/** Removes what a resolved request's window kept; nothing to do for one without a draft. */
export function dropRequestDraft(requestId: string): void {
  const target = requestDraftTarget(requestId);
  if (hasDraft(target)) void dropDraft(target);
}

/** The state of a pending request's window, kept as a draft. */
export function useRequestDraft<T>(requestId: string, start: () => T): [T, (next: (s: T) => T) => void] {
  const [initial] = useState(start);
  const [state, setState] = useState(() => readRequestDraft(requestId, initial));
  const latest = useRef(state);
  const set = useCallback(
    (next: (s: T) => T) => {
      latest.current = next(latest.current);
      setState(latest.current);
      writeRequestDraft(requestId, initial, latest.current);
    },
    [requestId, initial],
  );
  return [state, set];
}

/** A chosen file of a form window. */
export interface KeptFile {
  name: string;
  mime?: string | undefined;
  data?: string | undefined;
  size: number;
}

export async function keepFiles(
  requestId: string,
  files: Readonly<Record<string, KeptFile | undefined>>,
  store: DraftAttachmentStore | null = idbStore(),
): Promise<void> {
  const drafts = Object.entries(files).flatMap(([id, f]) =>
    f?.data ? [{ id, name: f.name, mime: f.mime ?? '', kind: 'file' as const, size: f.size, data: f.data }] : [],
  );
  const target = requestDraftTarget(requestId);
  try {
    await (drafts.length ? store?.put(target, drafts) : store?.delete(target));
  } catch {
    // IndexedDB failed: the file stays on this page only
  }
}

/** The kept files of a form window by field id. */
export async function readFiles(
  requestId: string,
  store: DraftAttachmentStore | null = idbStore(),
): Promise<Record<string, KeptFile & { data: string }>> {
  try {
    const drafts = (await store?.get(requestDraftTarget(requestId))) ?? [];
    return Object.fromEntries(
      drafts.flatMap((d) => (d.data ? [[d.id, { name: d.name, mime: d.mime, data: d.data, size: d.size }]] : [])),
    );
  } catch {
    return {};
  }
}

/** Drops the draft of a request shown as resolved (answered in another tab, cancelled by its session). */
export function useDropResolved(requestId: string, pending: boolean): void {
  useEffect(() => {
    if (!pending) dropRequestDraft(requestId);
  }, [requestId, pending]);
}
