/**
 * Composer drafts (task VM-83): what the owner is typing survives switching tabs/pages and a reload. The text lives in
 * `localStorage` (per origin = per master) under `vm-draft:<target>` — targets like `controller:<project id>`,
 * `controller:global`, `chat:<project id>:<run id>`, `steer:<run id>`, `takeover:<run id>`,
 * `task-note:<task id>`, `edit:<run input id>` (an edit of a sent message, VM-2618), `request:<chat request id>` (JSON, VM-2653) — saved debounced (300 ms) and on
 * `pagehide`/hidden, removed when the text is empty. Pending attachments go to IndexedDB (`vibem-drafts`), already
 * downscaled. A message the server took is no draft any more, wherever the owner is by then (`draftSent`, VM-2637); a
 * failed send keeps it. Two targets whose conversations change places swap
 * their drafts (`swapDrafts`, VM-2527). Drafts older than 30 days are pruned on load;
 * signing out removes them all (shared machines).
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AttachmentDraft } from './attachmentsModel.js';
import { useHoldReload } from '../lib/update.js';

export const DRAFT_PREFIX = 'vm-draft:';
export const DRAFT_MAX_AGE_MS = 30 * 86_400_000;
export const DRAFT_SAVE_MS = 300;
/** Fired on `window` whenever a draft is written or removed in this tab (`storage` covers the other tabs). */
export const DRAFT_EVENT = 'vm-drafts';

/** The part of `Storage` drafts use (tests pass a map). */
export interface DraftKV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

interface StoredDraft {
  text: string;
  /** Last change (ms). */
  at: number;
}

function local(): DraftKV | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // storage disabled
  }
}

function announce(): void {
  try {
    globalThis.dispatchEvent?.(new Event(DRAFT_EVENT));
  } catch {
    // no window (tests, SSR)
  }
}

function parse(raw: string | null): StoredDraft | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<StoredDraft>;
    return typeof v.text === 'string' && typeof v.at === 'number' ? { text: v.text, at: v.at } : null;
  } catch {
    return null;
  }
}

/** The saved text of a target ('' when none). */
export function readDraft(target: string, kv: DraftKV | null = local()): string {
  return parse(kv?.getItem(DRAFT_PREFIX + target) ?? null)?.text ?? '';
}

/** Saves the text of a target; empty (only whitespace) removes it. Never throws (a full storage keeps nothing). */
export function writeDraft(target: string, text: string, now = Date.now(), kv: DraftKV | null = local()): void {
  if (!kv) return;
  try {
    if (text.trim()) kv.setItem(DRAFT_PREFIX + target, JSON.stringify({ text, at: now } satisfies StoredDraft));
    else kv.removeItem(DRAFT_PREFIX + target);
  } catch {
    // quota exceeded: the text stays in the composer, just not across a reload
  }
  announce();
}

/** Whether a target has a saved draft. */
export function hasDraft(target: string, kv: DraftKV | null = local()): boolean {
  return readDraft(target, kv).trim() !== '';
}

/** A mounted composer: saves what it has not written yet, or shows its target's stored draft again. */
export interface DraftComposer {
  flush(): void;
  /** `part`: the texts swap at once, the attachments when IndexedDB is done. */
  reload(targets: readonly string[], part: 'text' | 'attachments'): void;
  /** The message of `target` was sent: takes it out of the box, `next` in its place; what was typed since stays. */
  sent(target: string, message: SentMessage, next: string): void;
}

/** What a composer handed to the server: its text and the ids of its attachment drafts. */
export interface SentMessage {
  text: string;
  files: readonly string[];
}

const composers = new Set<DraftComposer>();

/** Registers a mounted composer for `swapDrafts`; returns the unregister. */
export function registerComposer(c: DraftComposer): () => void {
  composers.add(c);
  return () => void composers.delete(c);
}

/**
 * Swaps the drafts of two targets, text and attachments (VM-2527: `Make main chat` swaps the conversations of two chat
 * ids, and unsent text belongs to its conversation). Composers save their latest text first and then show their
 * target's new draft, so none writes the old one back. The texts are swapped when this returns; the promise settles
 * after the attachments and never rejects.
 */
export async function swapDrafts(
  a: string,
  b: string,
  kv: DraftKV | null = local(),
  store: DraftAttachmentStore | null = idbStore(),
): Promise<void> {
  if (a === b) return;
  for (const c of composers) c.flush();
  if (kv) {
    const [keyA, keyB] = [DRAFT_PREFIX + a, DRAFT_PREFIX + b];
    const [rawA, rawB] = [kv.getItem(keyA), kv.getItem(keyB)];
    // Both removed first: the swap then never needs more room than the two drafts had.
    kv.removeItem(keyA);
    kv.removeItem(keyB);
    try {
      if (rawB !== null) kv.setItem(keyA, rawB);
      if (rawA !== null) kv.setItem(keyB, rawA);
    } catch {
      // storage full: as in writeDraft, a draft that does not fit is not kept
    }
  }
  for (const c of composers) c.reload([a, b], 'text');
  announce();
  if (!store) return;
  try {
    await store.swap(a, b);
  } catch {
    return; // IndexedDB failed: the attachments stay where they were
  }
  for (const c of composers) c.reload([a, b], 'attachments');
}

/**
 * What stays in a box once the message `sent` from it arrived (VM-2584): `next` when it still holds just that message,
 * only the new part when the owner typed on behind it, and any other text as it is.
 */
export function afterSend(now: string, sent: string, next = ''): string {
  const message = sent.trim();
  const text = now.trimStart();
  if (!message || !text.startsWith(message)) return now.trim() === message ? next : now;
  return text.slice(message.length).trimStart() || next;
}

const sentFiles = new Set<string>();
/** An attachment draft that went out with a message: a composer that was still loading must not show it again. */
export const isSentFile = (id: string): boolean => sentFiles.has(id);

/**
 * The server took the message of `target` (VM-2637). Call it from the request itself (`mutationFn`), not from a callback
 * of `mutate()`: those are not called once the page is left. Clears the open composer, also one opened since the send,
 * and the stored draft; text typed since and files added since stay ({@link afterSend}). Never rejects.
 */
export async function draftSent(
  target: string,
  message: SentMessage,
  next = '',
  kv: DraftKV | null = local(),
  store: DraftAttachmentStore | null = idbStore(),
): Promise<void> {
  for (const id of message.files) sentFiles.add(id);
  for (const c of composers) c.flush();
  for (const c of composers) c.sent(target, message, next);
  const stored = readDraft(target, kv);
  const left = afterSend(stored, message.text, next);
  if (left !== stored) writeDraft(target, left, Date.now(), kv);
  if (!message.files.length) return;
  try {
    await store?.remove(message.files);
  } catch {
    // IndexedDB failed: the files are hidden until a reload
  }
}

function draftKeys(kv: DraftKV): string[] {
  const out: string[] = [];
  for (let i = 0; i < kv.length; i++) {
    const k = kv.key(i);
    if (k?.startsWith(DRAFT_PREFIX)) out.push(k);
  }
  return out;
}

/** Removes drafts older than `maxAge` (and unreadable ones); returns the pruned targets. */
export function pruneDrafts(now = Date.now(), kv: DraftKV | null = local(), maxAge = DRAFT_MAX_AGE_MS): string[] {
  if (!kv) return [];
  const pruned: string[] = [];
  for (const k of draftKeys(kv)) {
    const d = parse(kv.getItem(k));
    if (!d || now - d.at > maxAge) {
      kv.removeItem(k);
      pruned.push(k.slice(DRAFT_PREFIX.length));
    }
  }
  return pruned;
}

/** Removes every draft — text and attachments (sign-out). */
export function clearDrafts(kv: DraftKV | null = local(), store: DraftAttachmentStore | null = idbStore()): void {
  if (kv) for (const k of draftKeys(kv)) kv.removeItem(k);
  void store?.clear().catch(() => undefined);
  clearConfigDrafts();
  announce();
}

/**
 * Where unsaved settings edits wait (VM-2073): this tab's session storage. Scopes: `global`, `project:<id>` (the shared
 * save bar), `permissions:<layer>` and `rules:<layer>:<prompt>` (VM-2588), `prompt-builder:<layer>`, `skill:<layer>`
 * and `pipeline:<layer>:<id>` (VM-2685; `<layer>` = `global` or a project id there), `node-resources:<id>` and
 * `node-settings:<id>` (VM-2594).
 */
export const CONFIG_DRAFT_PREFIX = 'vm-config-draft:';

/** The kept edits of a scope, null when there are none. */
export function readTabDraft(scope: string | undefined): string | null {
  if (!scope || typeof sessionStorage === 'undefined') return null;
  try {
    return sessionStorage.getItem(CONFIG_DRAFT_PREFIX + scope);
  } catch {
    return null;
  }
}

/** The kept edits of a scope that stores JSON; null when there are none or they cannot be read. */
export function readTabJson<T>(scope: string, parse: (text: string) => unknown = JSON.parse): T | null {
  const text = readTabDraft(scope);
  if (!text) return null;
  try {
    const v = parse(text);
    return v && typeof v === 'object' ? (v as T) : null;
  } catch {
    return null;
  }
}

/** After a save: what was sent is no draft any more, also when the page was left meanwhile; newer edits stay. */
export function dropSentTabDraft(scope: string, sent: string | null): void {
  if (sent !== null && readTabDraft(scope) === sent) writeTabDraft(scope, null);
}

/** Keeps the edits of a scope; null removes them. Never throws. */
export function writeTabDraft(scope: string | undefined, text: string | null): void {
  if (!scope || typeof sessionStorage === 'undefined') return;
  try {
    if (text === null) sessionStorage.removeItem(CONFIG_DRAFT_PREFIX + scope);
    else sessionStorage.setItem(CONFIG_DRAFT_PREFIX + scope, text);
  } catch {
    // Storage full or off: the edits still live on this page.
  }
}

/**
 * Keeps a page's unsaved edits (`text`, null = none) while it is open, so leaving it through a link, Back or a reload
 * loses nothing; read them back with `readTabDraft` on mount. While `unsaved`, closing the tab asks first
 * and the page does not reload itself after an update (VM-2682).
 */
export function useTabDraft(scope: string | undefined, text: string | null, unsaved = text !== null): void {
  useEffect(() => writeTabDraft(scope, text), [scope, text]);
  useHoldReload(unsaved);
  useEffect(() => {
    if (!unsaved) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [unsaved]);
}

/** Unsaved settings edits kept in this tab go at sign-out too. */
function clearConfigDrafts(): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(CONFIG_DRAFT_PREFIX)) keys.push(k);
    }
    for (const k of keys) sessionStorage.removeItem(k);
  } catch {
    // Storage off: nothing kept.
  }
}

// ── Attachments (IndexedDB) ───────────────────────────────────────────────────────────────────────────────────────

/** Where pending attachments of a draft are kept. */
export interface DraftAttachmentStore {
  get(target: string): Promise<AttachmentDraft[] | undefined>;
  put(target: string, drafts: AttachmentDraft[], now?: number): Promise<void>;
  delete(target: string): Promise<void>;
  /** Changes one stored attachment, whichever target it is kept under now; nothing when it is gone. */
  update(id: string, change: (draft: AttachmentDraft) => AttachmentDraft): Promise<void>;
  /** Removes attachments by id, whichever target they are kept under now. */
  remove(ids: readonly string[]): Promise<void>;
  /** Exchanges the entries of two targets in one step. */
  swap(a: string, b: string): Promise<void>;
  clear(): Promise<void>;
  /** Removes entries last changed before `before` (ms). */
  prune(before: number): Promise<void>;
}

const IDB_NAME = 'vibem-drafts';
const IDB_STORE = 'attachments';

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

let storeSingleton: DraftAttachmentStore | null | undefined;

/** The browser's IndexedDB store, or null when IndexedDB is not available. */
export function idbStore(): DraftAttachmentStore | null {
  if (storeSingleton !== undefined) return storeSingleton;
  const idb = globalThis.indexedDB as IDBFactory | undefined;
  if (!idb) return (storeSingleton = null);
  let db: Promise<IDBDatabase> | null = null;
  const open = () =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = idb.open(IDB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => {
        db = null;
        reject(r.error ?? new Error('IndexedDB is not available'));
      };
    }));
  const tx = async (mode: IDBTransactionMode) => (await open()).transaction(IDB_STORE, mode).objectStore(IDB_STORE);
  storeSingleton = {
    async get(target) {
      const v = (await request((await tx('readonly')).get(target))) as { drafts?: AttachmentDraft[] } | undefined;
      return v?.drafts;
    },
    async put(target, drafts, now = Date.now()) {
      await request((await tx('readwrite')).put({ drafts, at: now }, target));
    },
    async delete(target) {
      await request((await tx('readwrite')).delete(target));
    },
    async update(id, change) {
      const store = await tx('readwrite');
      for (const k of await request(store.getAllKeys())) {
        const v = (await request(store.get(k))) as { drafts?: AttachmentDraft[]; at?: number } | undefined;
        if (!v?.drafts?.some((d) => d.id === id)) continue;
        await request(store.put({ ...v, drafts: v.drafts.map((d) => (d.id === id ? change(d) : d)) }, k));
        return;
      }
    },
    async remove(ids) {
      const store = await tx('readwrite');
      for (const k of await request(store.getAllKeys())) {
        const v = (await request(store.get(k))) as { drafts?: AttachmentDraft[]; at?: number } | undefined;
        const drafts = v?.drafts?.filter((d) => !ids.includes(d.id));
        if (!v || !drafts || drafts.length === v.drafts?.length) continue;
        if (drafts.length) await request(store.put({ ...v, drafts }, k));
        else await request(store.delete(k));
      }
    },
    async swap(a, b) {
      // One transaction: a composer that opens now reads after it.
      const store = await tx('readwrite');
      const [atA, atB] = await Promise.all([request<unknown>(store.get(a)), request<unknown>(store.get(b))]);
      const move = async (value: unknown, to: string): Promise<void> => {
        if (value === undefined) await request(store.delete(to));
        else await request(store.put(value, to));
      };
      await Promise.all([move(atB, a), move(atA, b)]);
    },
    async clear() {
      await request((await tx('readwrite')).clear());
    },
    async prune(before) {
      const store = await tx('readwrite');
      const keys = await request(store.getAllKeys());
      for (const k of keys) {
        const v = (await request(store.get(k))) as { at?: number } | undefined;
        if (!v || typeof v.at !== 'number' || v.at < before) store.delete(k);
      }
    },
  };
  return storeSingleton;
}

let pruned = false;
/** Prunes old drafts once per page load. */
function pruneOnce(): void {
  if (pruned) return;
  pruned = true;
  pruneDrafts();
  void idbStore()
    ?.prune(Date.now() - DRAFT_MAX_AGE_MS)
    .catch(() => undefined);
}

/** The composer of a project's next chat (a workshop with no chat open, VM-2593); counts as one of its chats' drafts. */
export const newChatDraft = (projectId: string): string => `chat:${projectId}:new`;

/** Leaves a message for the composer of `target`, text and attachments, before it opens. Never rejects. */
export async function keepDraft(
  target: string,
  text: string,
  attachments: AttachmentDraft[],
  kv: DraftKV | null = local(),
  store: DraftAttachmentStore | null = idbStore(),
): Promise<void> {
  writeDraft(target, text, Date.now(), kv);
  try {
    await (attachments.length ? store?.put(target, attachments) : store?.delete(target));
  } catch {
    // IndexedDB failed: the text is kept
  }
}

/** Removes the draft of `target`, text and attachments: its message was sent. */
export function dropDraft(
  target: string,
  kv: DraftKV | null = local(),
  store: DraftAttachmentStore | null = idbStore(),
): Promise<void> {
  return keepDraft(target, '', [], kv, store);
}

// ── Hooks ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The composer text of `target`, kept as a draft (null target = plain state, nothing saved). Restored on mount and when
 * the target changes; saved 300 ms after the last change, on `pagehide`/hidden and on unmount.
 */
export function useDraft(target: string | null): [string, (text: string) => void] {
  pruneOnce();
  const [state, setState] = useState(() => ({ target, text: target ? readDraft(target) : '' }));
  let text = state.text;
  if (state.target !== target) {
    // Another chat in the same component: show its own draft (React re-renders at once with the new state).
    text = target ? readDraft(target) : '';
    setState({ target, text });
  }
  const shown = useRef(text);
  shown.current = text;
  const pending = useRef<{ target: string; text: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const p = pending.current;
    pending.current = null;
    if (p) writeDraft(p.target, p.text);
  }, []);
  const setText = useCallback(
    (next: string) => {
      setState({ target, text: next });
      shown.current = next;
      if (!target) return;
      if (pending.current && pending.current.target !== target) flush();
      pending.current = { target, text: next };
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, DRAFT_SAVE_MS);
    },
    [target, flush],
  );
  useEffect(
    () =>
      registerComposer({
        flush,
        reload: (targets, part) => {
          if (part === 'text' && target && targets.includes(target)) setState({ target, text: readDraft(target) });
        },
        sent: (to, message, next) => {
          if (to === target) setState({ target, text: afterSend(shown.current, message.text, next) });
        },
      }),
    [target, flush],
  );
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
      flush(); // leaving the page or the chat: save now
    };
  }, [flush]);
  return [text, setText];
}

function subscribe(cb: () => void): () => void {
  window.addEventListener(DRAFT_EVENT, cb);
  window.addEventListener('storage', cb);
  return () => {
    window.removeEventListener(DRAFT_EVENT, cb);
    window.removeEventListener('storage', cb);
  };
}

/** The small "draft" dot of a tab or list row (task VM-83). */
export const DRAFT_DOT_CLASS = 'ml-1.5 inline-block size-1.5 shrink-0 rounded-full bg-[var(--ac)] align-middle';

/** Targets with a saved draft. */
export function draftTargets(kv: DraftKV | null = local()): string[] {
  if (!kv) return [];
  return draftKeys(kv)
    .filter((k) => (parse(kv.getItem(k))?.text.trim() ?? '') !== '')
    .map((k) => k.slice(DRAFT_PREFIX.length));
}

/** Whether a draft matches: a target exactly, or — ending in `:` — any target with that prefix. */
export function draftMatches(targets: readonly string[], wanted: readonly string[]): boolean {
  return targets.some((t) => wanted.some((w) => (w.endsWith(':') ? t.startsWith(w) : t === w)));
}

/**
 * Whether any of `wanted` (targets, or prefixes ending in `:` like `chat:<project id>:`) has a saved draft — the
 * "draft" dots on tabs and chat lists; live across tabs.
 */
export function useHasDraft(...wanted: (string | null | undefined)[]): boolean {
  const key = wanted.filter(Boolean).join('\n');
  return useSyncExternalStore(
    subscribe,
    () => key !== '' && draftMatches(draftTargets(), key.split('\n')),
    () => false,
  );
}
