/**
 * What the retention settings keep now (VM-1737): `GET /system/storage/usage` (owner only) as a "Now: …" line under the
 * first row of each item in Settings › General › Storage and retention. A caller without the right, or a master that
 * cannot tell, gets no line; values and editing are the rows' own.
 */
import { useQuery } from '@tanstack/react-query';
import type { StorageUsage } from '@vibem/shared';
import type { ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { bytes } from '../containers/model.js';

export const STORAGE_USAGE_KEY = ['system', 'storage', 'usage'] as const;

export function useStorageUsage(enabled = true) {
  return useQuery({
    queryKey: STORAGE_USAGE_KEY,
    queryFn: () => api.ops.getStorageUsage({}) as Promise<StorageUsage>,
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

type Item = StorageUsage['items'][number];

const PLURALS: Record<string, string> = { entry: 'entries' };

/** `Now: 34,012 entries · 18 MB · 2 dormant, 1 archived`; null when the master knows nothing about the item. */
export function usageText(item: Item): string | null {
  const parts: string[] = [];
  if (item.count !== null) {
    const noun = item.count === 1 ? item.noun : (PLURALS[item.noun] ?? `${item.noun}s`);
    parts.push(`${item.count.toLocaleString('en-US')} ${noun}`);
  }
  if (item.bytes !== null) parts.push(bytes(item.bytes));
  if (item.note) parts.push(item.note);
  return parts.length ? `Now: ${parts.join(' · ')}` : null;
}

const matches = (pattern: string, path: string) =>
  pattern === path || (pattern.endsWith('.*') && path.startsWith(pattern.slice(0, -1)));

/**
 * The path each item's line goes under: the first of its settings among `paths` (in their order, so a pattern's line
 * sits under its first concrete key) — one line per item, not one per row.
 */
export function usageHintPaths(usage: StorageUsage, paths: readonly string[]): Map<string, Item> {
  const out = new Map<string, Item>();
  for (const item of usage.items) {
    for (const s of item.settings) {
      const at = paths.find((p) => matches(s, p) && !out.has(p));
      if (at) {
        out.set(at, item);
        break;
      }
    }
  }
  return out;
}

export function usageHints(usage: StorageUsage | undefined, paths: readonly string[]): Record<string, ReactNode> {
  if (!usage) return {};
  const out: Record<string, ReactNode> = {};
  for (const [path, item] of usageHintPaths(usage, paths)) {
    const text = usageText(item);
    if (text)
      out[path] = (
        <span className="text-[12px] text-tx3" data-usage={item.id}>
          {text}
        </span>
      );
  }
  return out;
}
