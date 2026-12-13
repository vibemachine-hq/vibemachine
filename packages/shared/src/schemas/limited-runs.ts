/**
 * Limited runs (task VM-1811, part of VM-1759 "pace runs around usage limits"): how often work runs hit a usage limit
 * and how long kept sessions waited for one, per day, per week and per account, so pacing can be compared before and
 * after. In `CycleStats.limited_runs` (one project) and `AccountUsage.limited_runs` (one account, every project).
 */
import { z } from 'zod';
import { named } from './registry.js';

/** Counts of one day (UTC) or one account. */
const LimitedRunsCounts = z.object({
  /** Work runs (dev, test, merge, research, design) that ended. */
  ended: z.int().min(0),
  /** Of them, those that ended `limited`. */
  limited: z.int().min(0),
  /** Minutes kept sessions waited on a limit (VM-1677: idle → resumed or ended), clipped to the period. */
  waited_minutes: z.number().min(0),
});

export const LimitedRuns = named(
  'LimitedRuns',
  LimitedRunsCounts.extend({
    /** limited / ended; null without ended runs. */
    rate: z.number().nullable(),
    /** limited × 1 / days and × 7 / days of the period. */
    per_day: z.number().min(0),
    per_week: z.number().min(0),
    /** Limit waits of kept sessions that overlap the period (a session waiting twice counts twice). */
    waits: z.int().min(0),
    /** waited_minutes per day and per week of the period. */
    waited_minutes_per_day: z.number().min(0),
    waited_minutes_per_week: z.number().min(0),
    /** One entry per UTC day of the period, oldest first (days without runs or waits included). */
    by_day: z.array(LimitedRunsCounts.extend({ day: z.string() })),
    /** Per account the run used (null = none stamped), most limited first; absent in a per-account report. */
    by_account: z.array(LimitedRunsCounts.extend({ account_id: z.string().nullable() })).optional(),
  }),
  'Work runs that ended limited and the time kept sessions waited on a usage limit (task VM-1811)',
);
export type LimitedRuns = z.infer<typeof LimitedRuns>;
