/** Zod-free rules of the node resource history (task VM-310), for `@vibem/shared/light`. */
export const NODE_HISTORY_RESOLUTIONS = ['1m', '15m'] as const;
export type NodeHistoryResolution = (typeof NODE_HISTORY_RESOLUTIONS)[number];

/** Bucket length per resolution, ms. */
export const NODE_HISTORY_STEP_MS: Readonly<Record<NodeHistoryResolution, number>> = {
  '1m': 60_000,
  '15m': 15 * 60_000,
};

/** How long each resolution is kept, ms (older buckets are removed by the `gc` job). */
export const NODE_HISTORY_KEEP_MS: Readonly<Record<NodeHistoryResolution, number>> = {
  '1m': 24 * 60 * 60_000,
  '15m': 30 * 24 * 60 * 60_000,
};

/** The finest resolution still kept for a range starting at `since` (ms). */
export function nodeHistoryResolutionFor(since: number, now: number): NodeHistoryResolution {
  return now - since <= NODE_HISTORY_KEEP_MS['1m'] ? '1m' : '15m';
}
