import type {
  ControllerRequestCause,
  InboxItem,
  InboxOwnerCheck,
  InboxOption,
  InboxSecretEntry,
  InboxStatus,
  InboxType,
  Urgency,
} from '@vibem/shared';
import { and, asc, desc, eq, gt, isNull, like, lte, sql } from 'drizzle-orm';
import { inboxItems, inboxSecrets } from '../schema.js';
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
  /** Question groups (task VM-927). */
  group_key?: string | null;
  recommended_option?: string | null;
  /** Run requests (task VM-888): why the run needed the controller. */
  cause?: ControllerRequestCause | null;
  /** Split owner checks (task VM-3124). */
  owner_check?: InboxOwnerCheck | null;
  /** The controller that handles it (owner checks VM-1761, requests from runs VM-3159) and since when. */
  handled_by?: string | null;
  handled_at?: string | null;
  auto_resolve_after?: number | null;
  auto_resolve_at?: string | null;
  /**
   * An owner-only value (task VM-437): stored apart from the item (`inbox_secrets`), the item gets `has_owner_value`.
   */
  secret?: InboxSecretEntry[];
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
  /** Items of one question group (task VM-927). */
  group_key?: string;
  /** Run requests of one cause (task VM-888). */
  cause?: ControllerRequestCause;
  /** Items linked to this task (VM-3081). */
  task_id?: string;
}

export function inboxRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: InboxInput): InboxItem {
      const item = db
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
          group_key: input.group_key ?? null,
          recommended_option: input.recommended_option ?? null,
          cause: input.cause ?? null,
          owner_check: input.owner_check ?? null,
          handled_by: input.handled_by ?? null,
          handled_at: input.handled_at ?? null,
          has_owner_value: input.secret !== undefined,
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
      if (input.secret !== undefined) {
        db.insert(inboxSecrets).values({ inbox_id: item.id, entries: input.secret, created_at: now() }).run();
      }
      return item;
    },

    /** The owner-only value of an item (task VM-437), while it has one. */
    secret(id: string): InboxSecretEntry[] | undefined {
      return db.select().from(inboxSecrets).where(eq(inboxSecrets.inbox_id, id)).get()?.entries;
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

    /** The items whose mute still runs at `nowIso`, the longest first. */
    muted(nowIso: string): InboxItem[] {
      return db
        .select()
        .from(inboxItems)
        .where(gt(inboxItems.muted_until, nowIso))
        .orderBy(desc(inboxItems.muted_until))
        .all();
    },

    /** The newest item with this dedup key (any status), if any. */
    byDedupKey(key: string): InboxItem | undefined {
      return db
        .select()
        .from(inboxItems)
        .where(eq(inboxItems.dedup_key, key))
        .orderBy(desc(inboxItems.created_at), desc(inboxItems.id))
        .limit(1)
        .get();
    },

    get(id: string): InboxItem | undefined {
      return db.select().from(inboxItems).where(eq(inboxItems.id, id)).get();
    },

    /**
     * The one item of the project (null = global items) whose id starts with `prefix` (task VM-1074: an id cut with
     * `…` in a run's text); undefined when none or more than one match.
     */
    byIdPrefix(prefix: string, projectId: string | null): InboxItem | undefined {
      if (!/^[0-9A-HJKMNP-TV-Z]{10,26}$/.test(prefix)) return undefined;
      const hits = db
        .select()
        .from(inboxItems)
        .where(
          and(
            like(inboxItems.id, `${prefix}%`),
            projectId === null ? isNull(inboxItems.project_id) : eq(inboxItems.project_id, projectId),
          ),
        )
        .limit(2)
        .all();
      return hits.length === 1 ? hits[0] : undefined;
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
            filter.task_id
              ? sql`exists (select 1 from json_each(${inboxItems.task_ids}) where json_each.value = ${filter.task_id})`
              : undefined,
            filter.urgency ? eq(inboxItems.urgency, filter.urgency) : undefined,
            filter.created_by ? eq(inboxItems.created_by, filter.created_by) : undefined,
            filter.group_key ? eq(inboxItems.group_key, filter.group_key) : undefined,
            filter.cause ? eq(inboxItems.cause, filter.cause) : undefined,
          ),
        )
        .orderBy(desc(inboxItems.created_at), desc(inboxItems.id))
        .all();
    },

    update(id: string, patch: InboxUpdate): InboxItem | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      // A closed item drops its owner-only value (task VM-437): it is only kept while the owner may still copy it.
      const closing = values.status !== undefined && values.status !== 'open';
      if (closing) db.delete(inboxSecrets).where(eq(inboxSecrets.inbox_id, id)).run();
      return db
        .update(inboxItems)
        .set({ ...values, ...(closing ? { has_owner_value: false } : {}), ...bump() })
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
