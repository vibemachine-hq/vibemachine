import {
  ACCOUNT_COLORS,
  type Account,
  type AccountKind,
  type AccountState,
  type Provider,
  type UsageWindow,
} from '@vibem/shared';
import { asc, eq, sql } from 'drizzle-orm';
import { accounts } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump, prepared } from './context.js';

export const EMPTY_USAGE_WINDOW: UsageWindow = {
  window_start: null,
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost_usd: 0,
  runs: 0,
};

export interface AccountInput {
  provider: Provider;
  name: string;
  kind: AccountKind;
  nodes?: string[];
  priority?: number;
  /** Palette index (task VM-348); omitted = {@link freeAccountColor} of the existing accounts. */
  color?: number;
  state?: AccountState;
  allowed_projects?: string[];
  secret?: string | null;
}

/**
 * The colour of a new account (task VM-348): the first palette index no account uses; with every index taken, the
 * least used one (the first of those). The palette orders far-apart hues first, so low indices stay distinct.
 */
export function freeAccountColor(used: readonly number[]): number {
  const count = new Array<number>(ACCOUNT_COLORS).fill(0);
  for (const c of used) if (c >= 0 && c < ACCOUNT_COLORS) count[c]! += 1;
  const fewest = Math.min(...count);
  return count.indexOf(fewest);
}

export type AccountUpdate = Partial<Omit<Account, 'id' | 'provider'>>;

/** What the master measures or observes on an account while it is used: telemetry, not edits. */
export type AccountTelemetry = Pick<AccountUpdate, 'usage_windows' | 'provider_limits' | 'checked_at' | 'node_states'>;

export function accountRepository({ db, newId }: RepoContext) {
  // Read for every usage report of a running session (VM-3081).
  const byId = prepared(() =>
    db
      .select()
      .from(accounts)
      .where(eq(accounts.id, sql.placeholder('id')))
      .prepare(),
  );
  return {
    create(input: AccountInput): Account {
      return db
        .insert(accounts)
        .values({
          id: newId(),
          provider: input.provider,
          name: input.name,
          kind: input.kind,
          nodes: input.nodes ?? [],
          priority: input.priority ?? 0,
          color:
            input.color ??
            freeAccountColor(
              db
                .select({ color: accounts.color })
                .from(accounts)
                .all()
                .map((r) => r.color),
            ),
          state: input.state ?? 'ok',
          enabled: true,
          limited_until: null,
          usage_windows: { five_hour: EMPTY_USAGE_WINDOW, weekly: EMPTY_USAGE_WINDOW },
          allowed_projects: input.allowed_projects ?? [],
          secret: input.secret ?? null,
          state_reason: null,
          node_states: {},
        })
        .returning()
        .get();
    },

    get(id: string): Account | undefined {
      return byId().get({ id });
    },

    getByName(name: string): Account | undefined {
      return db.select().from(accounts).where(eq(accounts.name, name)).get();
    },

    /** Ordered by priority (lower first), then name. */
    list(filter: { provider?: Provider } = {}): Account[] {
      return db
        .select()
        .from(accounts)
        .where(filter.provider ? eq(accounts.provider, filter.provider) : undefined)
        .orderBy(asc(accounts.priority), asc(accounts.name))
        .all();
    },

    update(id: string, patch: AccountUpdate): Account | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(accounts)
        .set({ ...values, ...bump() })
        .where(eq(accounts.id, id))
        .returning()
        .get();
    },

    /**
     * Stores telemetry of an account in use (VM-2571): usage counters, provider limit windows, the last accepted
     * login. Like node heartbeats these are not edits: `version` stays, so an owner's open edit (`If-Match`) does not
     * turn stale with every turn of a run. State changes and owner actions use `update`.
     */
    record(id: string, patch: AccountTelemetry): Account | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db.update(accounts).set(values).where(eq(accounts.id, id)).returning().get();
    },

    /** Runs of the account keep existing with `account_id = null`. */
    delete(id: string): boolean {
      return db.delete(accounts).where(eq(accounts.id, id)).run().changes > 0;
    },
  };
}

export type AccountRepository = ReturnType<typeof accountRepository>;
