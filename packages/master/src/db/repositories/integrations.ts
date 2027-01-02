import { asc, eq } from 'drizzle-orm';
import type { IntegrationHealth } from '@vibem/shared';
import { integrations } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

/** An integration row (SPEC §17.44.1, task VM-817). */
export type IntegrationRow = typeof integrations.$inferSelect;

export type IntegrationInsert = Omit<
  IntegrationRow,
  'id' | 'version' | 'name_key' | 'created_at' | 'updated_at' | 'detected_at' | 'last_test' | 'run_modes'
> &
  Partial<Pick<IntegrationRow, 'id' | 'detected_at' | 'last_test' | 'run_modes'>>;

export type IntegrationUpdate = Partial<
  Omit<IntegrationRow, 'id' | 'version' | 'name_key' | 'created_at' | 'updated_at' | 'source'>
>;

export const UNKNOWN_HEALTH: IntegrationHealth = {
  state: 'unknown',
  error: null,
  checked_at: null,
  since: null,
  failures: 0,
};

export function integrationRepository({ db, newId, now }: RepoContext) {
  return {
    list(): IntegrationRow[] {
      return db.select().from(integrations).orderBy(asc(integrations.created_at), asc(integrations.id)).all();
    },

    get(id: string): IntegrationRow | undefined {
      return db.select().from(integrations).where(eq(integrations.id, id)).get();
    },

    /** By name, ignoring case. */
    byName(name: string): IntegrationRow | undefined {
      return db.select().from(integrations).where(eq(integrations.name_key, name.toLowerCase())).get();
    },

    create(input: IntegrationInsert): IntegrationRow {
      const at = now();
      return db
        .insert(integrations)
        .values({
          ...input,
          id: input.id ?? newId(),
          name_key: input.name.toLowerCase(),
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
    },

    /** A user-visible change: bumps the version. */
    update(id: string, patch: IntegrationUpdate): IntegrationRow | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(integrations)
        .set({
          ...values,
          ...(values.name !== undefined ? { name_key: values.name.toLowerCase() } : {}),
          updated_at: now(),
          ...bump(),
        })
        .where(eq(integrations.id, id))
        .returning()
        .get();
    },

    /**
     * Check results (health, capabilities, last test): no version bump, so a running check never makes the owner's
     * pending edit a 412.
     */
    noteCheck(
      id: string,
      patch: Partial<Pick<IntegrationRow, 'health' | 'capabilities' | 'detected_at' | 'last_test'>>,
    ): IntegrationRow | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db.update(integrations).set(values).where(eq(integrations.id, id)).returning().get();
    },

    delete(id: string): boolean {
      return db.delete(integrations).where(eq(integrations.id, id)).run().changes > 0;
    },
  };
}

export type IntegrationRepository = ReturnType<typeof integrationRepository>;
