/**
 * Account limit history (task VM-1008): one row per account and 15-minute bucket. Each sample keeps the bucket's
 * highest 5 h / weekly use and adds the minutes the account was limited since the previous sample.
 */
import { asc, gte, lt, sql } from 'drizzle-orm';
import { accountSamples } from '../schema.js';
import type { RepoContext } from './context.js';

export interface AccountSampleInput {
  five_hour: number | null;
  weekly: number | null;
  limited_min: number;
}

export interface AccountSampleRow extends AccountSampleInput {
  account_id: string;
  at: string;
  samples: number;
}

export function accountSampleRepository({ db }: RepoContext) {
  const t = accountSamples;
  return {
    /** Folds one sample into the bucket starting at `at` (ISO). */
    add(accountId: string, at: string, input: AccountSampleInput): void {
      db.insert(t)
        .values({ account_id: accountId, at, ...input, samples: 1 })
        .onConflictDoUpdate({
          target: [t.account_id, t.at],
          set: {
            samples: sql`${t.samples} + 1`,
            five_hour: sql`CASE WHEN excluded.five_hour IS NULL THEN ${t.five_hour} WHEN ${t.five_hour} IS NULL THEN excluded.five_hour ELSE max(${t.five_hour}, excluded.five_hour) END`,
            weekly: sql`CASE WHEN excluded.weekly IS NULL THEN ${t.weekly} WHEN ${t.weekly} IS NULL THEN excluded.weekly ELSE max(${t.weekly}, excluded.weekly) END`,
            limited_min: sql`${t.limited_min} + excluded.limited_min`,
          },
        })
        .run();
    },

    /** Every account's buckets starting at or after `since` (ISO), oldest first. */
    list(since: string): AccountSampleRow[] {
      return db.select().from(t).where(gte(t.at, since)).orderBy(asc(t.at)).all();
    },

    /** Removes buckets that start before `before` (ISO); returns how many. */
    purge(before: string): number {
      return db.delete(t).where(lt(t.at, before)).run().changes;
    },
  };
}

export type AccountSampleRepository = ReturnType<typeof accountSampleRepository>;
