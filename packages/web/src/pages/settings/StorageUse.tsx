/**
 * What each Storage and retention setting holds now (VM-1737, `GET /system/storage/use`): a line under the row's
 * control — "Now: 12,480 activity log entries · 34 MB". Master-wide numbers, so only the global settings show them.
 */
import { useQuery } from '@tanstack/react-query';
import type { StorageUse, StorageUseItem } from '@vibem/shared';
import type { ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { bytes } from '../containers/model.js';

export const STORAGE_USE_KEY = ['system', 'storage', 'use'] as const;

/** "12,480 activity log entries · 34 MB" (about … for estimates); null when the master knows neither. */
export function storageUseLine(
  item: Pick<StorageUseItem, 'what' | 'one' | 'count' | 'bytes' | 'approx'>,
): string | null {
  if (item.count === null && item.bytes === null) return null;
  const parts: string[] = [];
  if (item.count !== null)
    parts.push(
      item.count === 0
        ? `no ${item.what}`
        : `${item.count.toLocaleString('en-US')} ${item.count === 1 ? item.one : item.what}`,
    );
  if (item.bytes !== null && item.count !== 0) parts.push(`${item.approx ? 'about ' : ''}${bytes(item.bytes)}`);
  return `Now: ${parts.join(' · ')}`;
}

/** Hints by setting key for the Storage and retention rows; empty while loading, on an error or when off. */
export function useStorageUseHints(enabled: boolean): Record<string, ReactNode> {
  const q = useQuery({
    queryKey: STORAGE_USE_KEY,
    queryFn: () => api.ops.getStorageUse({}) as Promise<StorageUse>,
    enabled,
    staleTime: 60_000,
  });
  const out: Record<string, ReactNode> = {};
  if (!enabled || !q.data) return out;
  for (const item of q.data.items) {
    const line = storageUseLine(item);
    if (!line) continue;
    out[item.setting] = (
      <span className="text-[12px] text-tx3" data-testid={`storage-use-${item.setting}`}>
        {line}
      </span>
    );
  }
  return out;
}
