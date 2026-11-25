import type { Account, AccountKind, AccountState, Provider, UsageWindow } from '@vibem/shared';
import { asc, eq } from 'drizzle-orm';
import { accounts } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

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
  state?: AccountState;
  allowed_projects?: string[];
  secret?: string | null;
}

export type AccountUpdate = Partial<Omit<Account, 'id' | 'provider'>>;

export function accountRepository({ db, newId }: RepoContext) {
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
          state: input.state ?? 'ok',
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
      return db.select().from(accounts).where(eq(accounts.id, id)).get();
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

    /** Runs of the account keep existing with `account_id = null`. */
    delete(id: string): boolean {
      return db.delete(accounts).where(eq(accounts.id, id)).run().changes > 0;
    },
  };
}

export type AccountRepository = ReturnType<typeof accountRepository>;
