import type { InboxItem, InboxOption, InboxStatus, InboxType, Urgency } from '@vibem/shared';
import { and, asc, desc, eq, gt, isNull, lte } from 'drizzle-orm';
import { inboxItems } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface InboxInput {
  /** null / omitted = global item. */
  project_id?: string | null;
  type: InboxType;
  title: string;
  context?: string;
  options?: InboxOption[];
  default_option?: string | null;
  urgency?: Urgency;
  blocking?: boolean;
  task_ids?: string[];
  run_id?: string | null;
  gate?: string | null;
  /** Re-login items (task 555): the account and, for a node login, the node. */
  account_id?: string | null;
  node_id?: string | null;
  /** Health items (task VM-125): one open item per key. */
  dedup_key?: string | null;
  auto_resolve_after?: number | null;
  auto_resolve_at?: string | null;
  /** Default `owner`. */
  created_by?: string;
}

export type InboxUpdate = Partial<Omit<InboxItem, 'id' | 'created_at' | 'created_by'>>;

export interface InboxListFilter {
  /** A project id, or `null` for global items only. */
  project_id?: string | null;
  status?: InboxStatus;
  type?: InboxType;
  urgency?: Urgency;
  created_by?: string;
}

export function inboxRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: InboxInput): InboxItem {
      return db
        .insert(inboxItems)
        .values({
          id: newId(),
          project_id: input.project_id ?? null,
          type: input.type,
          title: input.title,
          context: input.context ?? '',
          options: input.options ?? [],
          default_option: input.default_option ?? null,
          urgency: input.urgency ?? 'normal',
          blocking: input.blocking ?? false,
          task_ids: input.task_ids ?? [],
          run_id: input.run_id ?? null,
          gate: input.gate ?? null,
          account_id: input.account_id ?? null,
          node_id: input.node_id ?? null,
          dedup_key: input.dedup_key ?? null,
          status: 'open',
          auto_resolve_after: input.auto_resolve_after ?? null,
          auto_resolve_at: input.auto_resolve_at ?? null,
          answer: null,
          thread: [],
          created_by: input.created_by ?? 'owner',
          created_at: now(),
        })
        .returning()
        .get();
    },

    /** Open items whose auto-resolve time has come (oldest deadline first). */
    listDue(nowIso: string, limit = 100): InboxItem[] {
      return db
        .select()
        .from(inboxItems)
        .where(and(eq(inboxItems.status, 'open'), lte(inboxItems.auto_resolve_at, nowIso)))
        .orderBy(asc(inboxItems.auto_resolve_at))
        .limit(limit)
        .all();
    },

    /** The newest health item of `key` whose check the owner muted past `nowIso` (task VM-145), if any. */
    mutedFor(key: string, nowIso: string): InboxItem | undefined {
      return db
        .select()
        .from(inboxItems)
        .where(and(eq(inboxItems.dedup_key, key), gt(inboxItems.muted_until, nowIso)))
        .orderBy(desc(inboxItems.muted_until))
        .limit(1)
        .get();
    },

    get(id: string): InboxItem | undefined {
      return db.select().from(inboxItems).where(eq(inboxItems.id, id)).get();
    },

    /** Newest first. */
    list(filter: InboxListFilter = {}): InboxItem[] {
      return db
        .select()
        .from(inboxItems)
        .where(
          and(
            filter.project_id === null
              ? isNull(inboxItems.project_id)
              : filter.project_id !== undefined
                ? eq(inboxItems.project_id, filter.project_id)
                : undefined,
            filter.status ? eq(inboxItems.status, filter.status) : undefined,
            filter.type ? eq(inboxItems.type, filter.type) : undefined,
            filter.urgency ? eq(inboxItems.urgency, filter.urgency) : undefined,
            filter.created_by ? eq(inboxItems.created_by, filter.created_by) : undefined,
          ),
        )
        .orderBy(desc(inboxItems.created_at), desc(inboxItems.id))
        .all();
    },

    update(id: string, patch: InboxUpdate): InboxItem | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(inboxItems)
        .set({ ...values, ...bump() })
        .where(eq(inboxItems.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(inboxItems).where(eq(inboxItems.id, id)).run().changes > 0;
    },
  };
}

export type InboxRepository = ReturnType<typeof inboxRepository>;
