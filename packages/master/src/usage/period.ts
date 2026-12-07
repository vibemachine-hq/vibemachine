/**
 * Periods of the Usage page's history sections (accounts, nodes; VM-1012): a preset range or a custom
 * `since`/`until`, with a bucket step that keeps a chart at a few dozen to ~200 points.
 */
import { HttpError } from '../errors.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Bucket step of a period of `span` ms: 15 min up to 2 days, 1 h up to 10, 4 h up to 45, else 1 day. */
export function historyStep(span: number): number {
  if (span <= 2 * DAY) return 15 * MIN;
  if (span <= 10 * DAY) return HOUR;
  if (span <= 45 * DAY) return 4 * HOUR;
  return DAY;
}

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;

export interface HistoryWindow<R extends string> {
  range: R | 'custom';
  sinceMs: number;
  untilMs: number;
  step: number;
}

/**
 * The window of a history report: `since` (and `until`, default now) win over the range; the start is floored to the
 * step so buckets line up.
 */
export function historyWindow<R extends string>(
  query: { range?: R | undefined; since?: string | undefined; until?: string | undefined },
  ranges: Record<R, { span: number; step: number }>,
  fallback: R,
  now: number,
): HistoryWindow<R> {
  if (query.since) {
    const from = Date.parse(query.since);
    const to = query.until ? Math.min(now, Date.parse(query.until)) : now;
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw HttpError.badRequest('since and until must be ISO times');
    if (from >= to) throw HttpError.badRequest('since must be before until');
    const step = historyStep(to - from);
    return { range: 'custom', sinceMs: floorTo(from, step), untilMs: to, step };
  }
  const range = query.range ?? fallback;
  const { span, step } = ranges[range];
  return { range, sinceMs: floorTo(now - span, step), untilMs: now, step };
}
