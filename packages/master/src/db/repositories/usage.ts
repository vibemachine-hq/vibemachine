/** SPEC §17.8 usage time series (task 157): 1-minute buckets, summed on write, grouped on read. */
import type { Provider } from '@vibem/shared';
import { and, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { runUsage, usageBuckets } from '../schema.js';
import { prepared, type RepoContext } from './context.js';

export interface UsageAdd {
  /** Any time inside the minute. */
  at: string;
  /** The run it belongs to: also added to its hour in `run_usage` (task VM-1007). */
  run_id?: string;
  project_id: string;
  account_id?: string | null;
  provider: Provider;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  requests: number;
  cost_usd: number;
  /** 1 when the cost of this record is unknown (task 223). */
  unpriced: number;
}

export interface UsageSeriesFilter {
  since: string;
  until: string;
  by: 'minute' | 'hour' | 'day';
  project_id?: string;
  account_id?: string;
  provider?: Provider;
  model?: string;
  /** Split the sums per account too (VM-740): each row carries `account_id` (null without one). */
  byAccount?: boolean;
}

const COUNTERS = [
  'input',
  'output',
  'cache_read',
  'cache_write',
  'reasoning',
  'requests',
  'cost_usd',
  'unpriced',
] as const;

/** `2026-11-25T10:07:31.123Z` → `2026-11-25T10:00:00.000Z`. */
export function hourOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid time: ${iso}`);
  d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

/** `2026-11-25T10:07:31.123Z` → `2026-11-25T10:07:00.000Z`. */
export function minuteOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid time: ${iso}`);
  d.setUTCSeconds(0, 0);
  return d.toISOString();
}

export function usageRepository({ db }: RepoContext) {
  // Two writes per usage report of every running session (VM-3081): built once.
  const { placeholder } = sql;
  const counterValues = Object.fromEntries(COUNTERS.map((c) => [c, placeholder(c)])) as Record<
    (typeof COUNTERS)[number],
    ReturnType<typeof placeholder>
  >;
  const added = (table: typeof usageBuckets | typeof runUsage) =>
    Object.fromEntries(COUNTERS.map((c) => [c, sql`${table[c]} + excluded.${sql.raw(c)}`])) as Record<
      (typeof COUNTERS)[number],
      SQL
    >;
  const addBucket = prepared(() =>
    db
      .insert(usageBuckets)
      .values({
        minute: placeholder('minute'),
        project_id: placeholder('project_id'),
        account_id: placeholder('account_id'),
        provider: placeholder('provider'),
        model: placeholder('model'),
        ...counterValues,
      })
      .onConflictDoUpdate({
        target: [
          usageBuckets.minute,
          usageBuckets.project_id,
          usageBuckets.account_id,
          usageBuckets.provider,
          usageBuckets.model,
        ],
        set: added(usageBuckets),
      })
      .prepare(),
  );
  const addRunHour = prepared(() =>
    db
      .insert(runUsage)
      .values({
        hour: placeholder('hour'),
        run_id: placeholder('run_id'),
        model: placeholder('model'),
        ...counterValues,
      })
      .onConflictDoUpdate({ target: [runUsage.hour, runUsage.run_id, runUsage.model], set: added(runUsage) })
      .prepare(),
  );
  return {
    /** Adds usage to its minute bucket. */
    add(u: UsageAdd): void {
      const row = {
        minute: minuteOf(u.at),
        project_id: u.project_id,
        account_id: u.account_id ?? '',
        provider: u.provider,
        model: u.model,
        input: u.input,
        output: u.output,
        cache_read: u.cache_read,
        cache_write: u.cache_write,
        reasoning: u.reasoning,
        requests: u.requests,
        cost_usd: u.cost_usd,
        unpriced: u.unpriced,
      };
      addBucket().run(row);
      if (u.run_id) addRunHour().run({ ...row, hour: hourOf(u.at), run_id: u.run_id });
    },

    /** Sums per bucket (minute/hour/day) × provider × model in `[since, until)`. */
    series(f: UsageSeriesFilter) {
      const bucket =
        f.by === 'minute'
          ? sql<string>`${usageBuckets.minute}`
          : f.by === 'hour'
            ? sql<string>`substr(${usageBuckets.minute}, 1, 13) || ':00:00.000Z'`
            : sql<string>`substr(${usageBuckets.minute}, 1, 10) || 'T00:00:00.000Z'`;
      const conds = [gte(usageBuckets.minute, minuteOf(f.since)), lt(usageBuckets.minute, f.until)];
      if (f.project_id) conds.push(eq(usageBuckets.project_id, f.project_id));
      if (f.account_id) conds.push(eq(usageBuckets.account_id, f.account_id));
      if (f.provider) conds.push(eq(usageBuckets.provider, f.provider));
      if (f.model) conds.push(eq(usageBuckets.model, f.model));
      const sum = (c: (typeof COUNTERS)[number]) => sql<number>`sum(${usageBuckets[c]})`.mapWith(Number);
      const counters = {
        input: sum('input'),
        output: sum('output'),
        cache_read: sum('cache_read'),
        cache_write: sum('cache_write'),
        reasoning: sum('reasoning'),
        requests: sum('requests'),
        cost_usd: sum('cost_usd'),
        unpriced: sum('unpriced'),
      };
      if (f.byAccount) {
        return db
          .select({
            bucket,
            provider: usageBuckets.provider,
            model: usageBuckets.model,
            account: usageBuckets.account_id,
            ...counters,
          })
          .from(usageBuckets)
          .where(and(...conds))
          .groupBy(bucket, usageBuckets.provider, usageBuckets.model, usageBuckets.account_id)
          .orderBy(bucket, usageBuckets.provider, usageBuckets.model, usageBuckets.account_id)
          .all()
          .map(({ account, ...row }) => ({ ...row, account_id: account || null }));
      }
      return db
        .select({
          bucket,
          provider: usageBuckets.provider,
          model: usageBuckets.model,
          input: sum('input'),
          output: sum('output'),
          cache_read: sum('cache_read'),
          cache_write: sum('cache_write'),
          reasoning: sum('reasoning'),
          requests: sum('requests'),
          cost_usd: sum('cost_usd'),
          unpriced: sum('unpriced'),
        })
        .from(usageBuckets)
        .where(and(...conds))
        .groupBy(bucket, usageBuckets.provider, usageBuckets.model)
        .orderBy(bucket, usageBuckets.provider, usageBuckets.model)
        .all();
    },
  };
}
