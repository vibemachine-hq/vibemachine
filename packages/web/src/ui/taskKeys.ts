/**
 * Task keys in rendered text (task VM-159): the detector that finds `VM-80`-style keys in a text run, and the client
 * store that resolves them in batches (`GET /tasks/lookup?keys=…`) with a cache, so a page with many keys sends one
 * request and hovering a key sends none.
 */
import type { TaskPreview } from '@vibem/shared';

/**
 * A task key in running text: a project prefix (`[A-Z][A-Z0-9]{0,9}`, KEY_PREFIX_PATTERN), a dash and a number. Not
 * part of a longer word, path, URL query or version (`a/VM-1`, `?task=VM-1`, `x.VM-1`, `VM-1-2`, `VM-1.5`).
 */
const KEY_IN_TEXT = /(?<![\w/.@=?&#~$%+-])([A-Z][A-Z0-9]{0,9}-[1-9]\d{0,6})(?![\w-]|\.\d)/g;
/** URLs and domain paths in plain text: keys inside them stay text. */
const URLISH = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"'`]*/gi;

export type KeyPart = string | { key: string };

/** Splits a text run into plain strings and task-key candidates (whether the task exists is resolved later). */
export function splitTaskKeys(text: string): KeyPart[] {
  if (!/[A-Z][A-Z0-9]{0,9}-\d/.test(text)) return text ? [text] : [];
  const skip: [number, number][] = [];
  for (const m of text.matchAll(URLISH)) skip.push([m.index, m.index + m[0].length]);
  const out: KeyPart[] = [];
  let last = 0;
  for (const m of text.matchAll(KEY_IN_TEXT)) {
    const at = m.index;
    if (skip.some(([a, b]) => at >= a && at < b)) continue;
    if (at > last) out.push(text.slice(last, at));
    out.push({ key: m[1]! });
    last = at + m[1]!.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The distinct task-key candidates of a text (in order of first appearance). */
export function taskKeysIn(text: string): string[] {
  const keys = splitTaskKeys(text).flatMap((p) => (typeof p === 'string' ? [] : [p.key]));
  return [...new Set(keys)];
}

export interface TaskRefEntry {
  /** null = no such task (or not visible). */
  preview: TaskPreview | null;
  at: number;
}

export interface TaskRefStoreOptions {
  /** One batch request; answers the previews of the keys that exist. */
  fetch: (keys: string[]) => Promise<TaskPreview[]>;
  now?: () => number;
  /** Collects the keys asked for within this many ms into one request. */
  batchMs?: number;
  /** A known task is fetched again after this long (status changes); unknown keys after `missTtlMs`. */
  ttlMs?: number;
  missTtlMs?: number;
}

/** The server's limit per request (TASK_LOOKUP_MAX). */
export const LOOKUP_BATCH = 100;

export interface TaskRefStore {
  /** Asks for keys: those not cached (or stale) and not in flight go into the next batch. */
  want(keys: readonly string[]): void;
  get(key: string): TaskRefEntry | undefined;
  subscribe(listener: () => void): () => void;
  /** Stores previews fetched elsewhere (e.g. a task list) without a request. */
  prime(previews: readonly TaskPreview[]): void;
}

export function createTaskRefStore(opts: TaskRefStoreOptions): TaskRefStore {
  const now = opts.now ?? Date.now;
  const batchMs = opts.batchMs ?? 15;
  const ttl = opts.ttlMs ?? 5 * 60_000;
  const missTtl = opts.missTtlMs ?? 60_000;
  const cache = new Map<string, TaskRefEntry>();
  const queued = new Set<string>();
  const inFlight = new Set<string>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const notify = () => {
    for (const l of listeners) l();
  };
  const fresh = (key: string) => {
    const e = cache.get(key);
    return e !== undefined && now() - e.at < (e.preview ? ttl : missTtl);
  };
  const flush = async () => {
    timer = undefined;
    const keys = [...queued];
    queued.clear();
    for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
      const chunk = keys.slice(i, i + LOOKUP_BATCH);
      for (const k of chunk) inFlight.add(k);
      void opts
        .fetch(chunk)
        .then(
          (previews) => {
            const at = now();
            const byKey = new Map(previews.map((p) => [p.key, p]));
            for (const k of chunk) cache.set(k, { preview: byKey.get(k) ?? null, at });
          },
          () => {
            // A failed lookup leaves the keys plain text for a while instead of retrying on every render.
            const at = now();
            for (const k of chunk) if (!cache.has(k)) cache.set(k, { preview: null, at });
          },
        )
        .finally(() => {
          for (const k of chunk) inFlight.delete(k);
          notify();
        });
    }
  };

  return {
    want(keys) {
      let added = false;
      for (const raw of keys) {
        const key = raw.toUpperCase();
        if (fresh(key) || inFlight.has(key) || queued.has(key)) continue;
        queued.add(key);
        added = true;
      }
      if (added && timer === undefined) timer = setTimeout(() => void flush(), batchMs);
    },
    get: (key) => cache.get(key.toUpperCase()),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prime(previews) {
      const at = now();
      for (const p of previews) cache.set(p.key, { preview: p, at });
      if (previews.length) notify();
    },
  };
}
