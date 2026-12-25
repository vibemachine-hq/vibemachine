/** SPEC §4.11 system tables: global config, secrets, activity events, push subscriptions, API tokens. */
import type { ActivityEvent, ApiToken, JsonObject, PushSubscription, Secret } from '@vibem/shared';
import { and, asc, desc, eq, gt, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import {
  apiTokens,
  config,
  events,
  knownHosts,
  outboxCursors,
  preferences,
  pushHeld,
  probes,
  provisionSessions,
  provisionTokens,
  pushSubscriptions,
  runs,
  secrets,
  telegramMessages,
} from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

const CONFIG_ROW_ID = 1;

export interface StoredConfig {
  data: JsonObject;
  updated_at: string;
  version: number;
}

/** The global config document (single row). Validation against the config schema is the caller's job. */
export function configRepository({ db, now, history }: RepoContext) {
  // Per-request readers (the preview host check, task 340) only need to know whether the config changed.
  const versionOnly = db
    .select({ version: config.version })
    .from(config)
    .where(eq(config.id, sql.placeholder('id')))
    .prepare();
  return {
    /** Version of the stored global config (undefined before the first write): a cheap change check for caches. */
    version(): number | undefined {
      return versionOnly.get({ id: CONFIG_ROW_ID })?.version;
    },

    get(): StoredConfig | undefined {
      return db
        .select({ data: config.data, updated_at: config.updated_at, version: config.version })
        .from(config)
        .where(eq(config.id, CONFIG_ROW_ID))
        .get();
    },

    put(data: JsonObject, reason?: string): StoredConfig {
      const updated_at = now();
      const stored = db
        .insert(config)
        .values({ id: CONFIG_ROW_ID, data, updated_at })
        .onConflictDoUpdate({ target: config.id, set: { data, updated_at, ...bump() } })
        .returning({ data: config.data, updated_at: config.updated_at, version: config.version })
        .get();
      history?.({
        entity: 'config',
        entity_id: 'global',
        version: stored.version,
        op: stored.version === 1 ? 'create' : 'update',
        data: stored,
        ...(reason ? { reason } : {}),
      });
      return stored;
    },
  };
}

const PREFERENCES_ROW_ID = 1;

/** The owner's preferences document (single row, SPEC §17.39). Validation is the caller's job. */
export function preferencesRepository({ db, now }: RepoContext) {
  return {
    get(): StoredConfig | undefined {
      return db
        .select({ data: preferences.data, updated_at: preferences.updated_at, version: preferences.version })
        .from(preferences)
        .where(eq(preferences.id, PREFERENCES_ROW_ID))
        .get();
    },

    put(data: JsonObject): StoredConfig {
      const updated_at = now();
      return db
        .insert(preferences)
        .values({ id: PREFERENCES_ROW_ID, data, updated_at })
        .onConflictDoUpdate({ target: preferences.id, set: { data, updated_at, ...bump() } })
        .returning({ data: preferences.data, updated_at: preferences.updated_at, version: preferences.version })
        .get();
    },
  };
}

export interface SecretPutInput {
  name: string;
  /** Already encrypted by the vault; stored as is. */
  value_enc: string;
  project_ids?: string[];
  /** Kept on replace when undefined; undefined on create = created by hand. */
  created_for?: string;
}

const secretMeta = {
  name: secrets.name,
  version: secrets.version,
  project_ids: secrets.project_ids,
  created_for: secrets.created_for,
  created_at: secrets.created_at,
  updated_at: secrets.updated_at,
};

/** Secrets: metadata accessors never return the value; `getValue` returns the encrypted value for the vault. */
export function secretRepository({ db, now }: RepoContext) {
  return {
    /** Creates or replaces a secret. `project_ids` is kept on replace unless given. */
    put(input: SecretPutInput): Secret {
      const ts = now();
      const set = {
        ...defined({
          value_enc: input.value_enc,
          project_ids: input.project_ids,
          created_for: input.created_for,
          updated_at: ts,
        }),
        ...bump(),
      };
      return db
        .insert(secrets)
        .values({
          name: input.name,
          value_enc: input.value_enc,
          project_ids: input.project_ids ?? [],
          created_for: input.created_for ?? null,
          created_at: ts,
          updated_at: ts,
        })
        .onConflictDoUpdate({ target: secrets.name, set })
        .returning(secretMeta)
        .get();
    },

    /** Moves auto-created secrets to a renamed owner (`created_for` `<kind>:<old>` → `<kind>:<new>`, task VM-104). */
    renameOwner(from: string, to: string): number {
      return db.update(secrets).set({ created_for: to }).where(eq(secrets.created_for, from)).run().changes;
    },

    /**
     * Moves a secret to a new name with `value_enc` re-encrypted for it (task VM-105); scope, owner and creation time
     * stay, the version goes up. Call inside a transaction; the caller checks that `to` is free.
     */
    rename(from: string, to: string, value_enc: string): Secret | undefined {
      const row = db.select().from(secrets).where(eq(secrets.name, from)).get();
      if (!row) return undefined;
      db.delete(secrets).where(eq(secrets.name, from)).run();
      return db
        .insert(secrets)
        .values({ ...row, name: to, value_enc, version: row.version + 1, updated_at: now() })
        .returning(secretMeta)
        .get();
    },

    get(name: string): Secret | undefined {
      return db.select(secretMeta).from(secrets).where(eq(secrets.name, name)).get();
    },

    getValue(name: string): string | undefined {
      return db.select({ v: secrets.value_enc }).from(secrets).where(eq(secrets.name, name)).get()?.v;
    },

    list(): Secret[] {
      return db.select(secretMeta).from(secrets).orderBy(asc(secrets.name)).all();
    },

    /** Secrets usable by a project's runs: scoped to it. */
    listForProject(projectId: string): Secret[] {
      return this.list().filter((s) => s.project_ids.includes(projectId));
    },

    setProjects(name: string, projectIds: string[]): Secret | undefined {
      return db
        .update(secrets)
        .set({ project_ids: projectIds, updated_at: now(), ...bump() })
        .where(eq(secrets.name, name))
        .returning(secretMeta)
        .get();
    },

    delete(name: string): boolean {
      return db.delete(secrets).where(eq(secrets.name, name)).run().changes > 0;
    },
  };
}

export interface EventInput {
  type: string;
  project_id?: string | null;
  actor: string;
  summary?: string;
  data?: JsonObject;
  schema_version?: number;
  request_id?: string | null;
  trace_id?: string | null;
  task_id?: string | null;
  run_id?: string | null;
  node_id?: string | null;
}

export interface EventListFilter {
  project_id?: string;
  type?: string;
  /** Any of these types or type prefixes (`task` matches `task` and `task.*`). */
  types?: readonly string[];
  /** None of these types or type prefixes (VM-2505). */
  without_types?: readonly string[];
  /** `seq < before_seq` (backwards paging). */
  before_seq?: number;
  /** `ts >= since` */
  since?: string;
  /** `ts < until` */
  until?: string;
  /** Exact actor, or a kind prefix: `controller` matches `controller` and `controller:*`. */
  actor?: string;
  run_id?: string;
  task_id?: string;
  node_id?: string;
  /** `seq > after_seq` (WS resume cursor). */
  after_seq?: number;
  /** `data.host_run_id`: the events of one CI run (VM-2394). */
  host_run_id?: string;
  limit?: number;
  /** Default `desc` (newest first); `asc` for replay. */
  order?: 'asc' | 'desc';
  /** Leave out job progress ticks (`job.updated` with `change: progress`): the activity log shows what happened (VM-383). */
  without_progress?: boolean;
  /** Leave out the events of these job kinds, except those of a failed job (VM-2817). */
  without_jobs?: readonly string[];
}

/** A `run.input*` event the retention keeps: its run's transcript is still there, or it opened a chat (VM-2695). */
const keptMessage = sql`(
  (${events.type} = 'run.input' OR ${prefixRange(events.type, 'run.input.')})
  AND EXISTS (
    SELECT 1 FROM ${runs} WHERE ${runs.id} = ${events.run_id} AND (
      ${runs.transcript_ref} IS NOT NULL
      OR (${runs.mode} = 'chat' AND ${events.type} = 'run.input' AND json_extract(${events.data}, '$.started') = 1)
    )
  )
)`;

/** Append-only activity / audit log. */
export function eventRepository({ db, newId, now }: RepoContext) {
  return {
    /** Use the same clock as durable event timestamps for relative lookbacks. */
    nowMs: () => Date.parse(now()),
    append(input: EventInput): ActivityEvent {
      return db
        .insert(events)
        .values({
          id: newId(),
          ts: now(),
          type: input.type,
          project_id: input.project_id ?? null,
          actor: input.actor,
          summary: input.summary ?? '',
          data: input.data ?? {},
          schema_version: input.schema_version ?? 1,
          request_id: input.request_id ?? null,
          trace_id: input.trace_id ?? null,
          task_id: input.task_id ?? null,
          run_id: input.run_id ?? null,
          node_id: input.node_id ?? null,
        })
        .returning()
        .get();
    },

    get(id: string): ActivityEvent | undefined {
      return db.select().from(events).where(eq(events.id, id)).get();
    },

    list(filter: EventListFilter = {}): ActivityEvent[] {
      const query = db
        .select()
        .from(events)
        .where(
          and(
            filter.project_id ? eq(events.project_id, filter.project_id) : undefined,
            filter.type ? eq(events.type, filter.type) : undefined,
            filter.run_id ? eq(events.run_id, filter.run_id) : undefined,
            filter.task_id ? eq(events.task_id, filter.task_id) : undefined,
            filter.node_id ? eq(events.node_id, filter.node_id) : undefined,
            filter.types && filter.types.length > 0
              ? or(...filter.types.map((t) => sql`(${events.type} = ${t} OR ${prefixRange(events.type, `${t}.`)})`))
              : undefined,
            ...(filter.without_types ?? []).map(
              (t) => sql`NOT (${events.type} = ${t} OR ${prefixRange(events.type, `${t}.`)})`,
            ),
            filter.before_seq !== undefined ? lt(events.seq, filter.before_seq) : undefined,
            filter.since ? gte(events.ts, filter.since) : undefined,
            filter.until ? lt(events.ts, filter.until) : undefined,
            filter.actor
              ? sql`(${events.actor} = ${filter.actor} OR ${prefixRange(events.actor, `${filter.actor}:`)})`
              : undefined,
            filter.after_seq !== undefined ? gt(events.seq, filter.after_seq) : undefined,
            filter.host_run_id !== undefined
              ? sql`json_extract(${events.data}, '$.host_run_id') = ${filter.host_run_id}`
              : undefined,
            filter.without_progress
              ? sql`NOT (${events.type} = 'job.updated' AND coalesce(json_extract(${events.data}, '$.change'), '') = 'progress')`
              : undefined,
            filter.without_jobs?.length
              ? sql`NOT (${prefixRange(events.type, 'job.')}
                  AND coalesce(json_extract(${events.data}, '$.job.kind'), '') IN ${[...filter.without_jobs]}
                  AND coalesce(json_extract(${events.data}, '$.job.status'), '') <> 'failed')`
              : undefined,
          ),
        )
        .orderBy(filter.order === 'asc' ? asc(events.seq) : desc(events.seq));
      return filter.limit !== undefined ? query.limit(filter.limit).all() : query.all();
    },

    /**
     * The first text message of a session (its oldest `run.input` with text), at most `max` characters of it: a chat's
     * title (VM-2695). Walks the run's own events from the oldest, so it stops at the opening message.
     */
    openingText(runId: string, max: number): string | null {
      const text = sql<string>`substr(trim(json_extract(${events.data}, '$.text'), char(9, 10, 13, 32)), 1, ${max})`;
      return (
        db
          .select({ text })
          .from(events)
          .where(and(eq(events.run_id, runId), eq(events.type, 'run.input'), sql`${text} <> ''`))
          .orderBy(asc(events.seq))
          .limit(1)
          .get()?.text ?? null
      );
    },

    /**
     * Retention: removes events older than `ts`, at most `limit` (the oldest first; VM-1505 deletes in batches so no
     * statement holds the write lock long); returns how many were removed. The messages of a session whose transcript is
     * kept stay with it, and so does the message that opened a chat, its title (VM-2695).
     */
    deleteBefore(ts: string, limit?: number): number {
      const old = and(lt(events.ts, ts), sql`NOT ${keptMessage}`);
      if (limit === undefined) return db.delete(events).where(old).run().changes;
      // The old rows sit at the head of the seq order: walking it stops after `limit` hits, no index on ts needed.
      const batch = db.select({ seq: events.seq }).from(events).where(old).orderBy(asc(events.seq)).limit(limit);
      return db.delete(events).where(inArray(events.seq, batch)).run().changes;
    },
  };
}

/**
 * `column` starts with `prefix` as a half-open range `prefix <= column < next(prefix)` (VM-1504): unlike
 * `substr(column, 1, n) = prefix` it can use an index on the column, and unlike `LIKE 'prefix%'` it needs no escaping
 * of `%`/`_` and stays case-sensitive. `prefix` ends in an ASCII separator (`.`, `:`), so bumping its last code unit
 * gives the smallest string above every string with that prefix under SQLite's binary collation.
 */
function prefixRange(column: SQLiteColumn, prefix: string): SQL {
  const upper = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
  return sql`(${column} >= ${prefix} AND ${column} < ${upper})`;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label?: string;
  user_agent?: string | null;
}

/** A stored subscription with its keys (the API shows `PushSubscription`, without them). */
export type PushSubscriptionRecord = PushSubscription & { keys: { p256dh: string; auth: string } };

export function pushSubscriptionRepository({ db, newId, now }: RepoContext) {
  return {
    /** Idempotent per endpoint: re-subscribing updates the keys and label, keeps the id and clears failures. */
    create(input: PushSubscriptionInput): PushSubscriptionRecord {
      const fresh = {
        keys: input.keys,
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.user_agent !== undefined ? { user_agent: input.user_agent } : {}),
        failures: 0,
        last_error: null,
      };
      return db
        .insert(pushSubscriptions)
        .values({ id: newId(), endpoint: input.endpoint, created_at: now(), ...fresh })
        .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: fresh })
        .returning()
        .get();
    },

    get(id: string): PushSubscriptionRecord | undefined {
      return db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, id)).get();
    },

    list(): PushSubscriptionRecord[] {
      return db.select().from(pushSubscriptions).orderBy(asc(pushSubscriptions.created_at)).all();
    },

    /** Records a delivery: ok resets the failure count, an error counts it. */
    recordSend(id: string, ok: boolean, error: string | null = null): void {
      const row = db.select().from(pushSubscriptions).where(eq(pushSubscriptions.id, id)).get();
      if (!row) return;
      db.update(pushSubscriptions)
        .set(
          ok ? { last_ok_at: now(), last_error: null, failures: 0 } : { last_error: error, failures: row.failures + 1 },
        )
        .where(eq(pushSubscriptions.id, id))
        .run();
    },

    delete(id: string): boolean {
      return db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id)).run().changes > 0;
    },

    /** Used when the push service reports the endpoint gone (404/410). */
    deleteByEndpoint(endpoint: string): boolean {
      return db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint)).run().changes > 0;
    },
  };
}

export interface HeldNotification {
  id: string;
  kind: string;
  title: string;
  url: string;
  created_at: string;
}

/** Notifications held during quiet hours (task 87). */
export function pushHeldRepository({ db, newId, now }: RepoContext) {
  return {
    add(input: { kind: string; title: string; url: string }): HeldNotification {
      return db
        .insert(pushHeld)
        .values({ id: newId(), ...input, created_at: now() })
        .returning()
        .get();
    },
    list(): HeldNotification[] {
      return db.select().from(pushHeld).orderBy(asc(pushHeld.created_at), asc(pushHeld.id)).all();
    },
    clear(ids: readonly string[]): void {
      if (ids.length)
        db.delete(pushHeld)
          .where(inArray(pushHeld.id, [...ids]))
          .run();
    },
  };
}

/** Which Telegram message carries which inbox item (task 88). */
export function telegramMessageRepository({ db, now }: RepoContext) {
  return {
    add(chatId: string, messageId: number, itemId: string): void {
      db.insert(telegramMessages)
        .values({ chat_id: chatId, message_id: messageId, item_id: itemId, created_at: now() })
        .onConflictDoNothing()
        .run();
    },
    itemOf(chatId: string, messageId: number): string | undefined {
      return db
        .select()
        .from(telegramMessages)
        .where(and(eq(telegramMessages.chat_id, chatId), eq(telegramMessages.message_id, messageId)))
        .get()?.item_id;
    },
  };
}

export type ProvisionTokenRecord = typeof provisionTokens.$inferSelect;

/** One-time provisioning tokens (task 420): hashes only; `use` marks one used exactly once. */
export function provisionTokenRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: {
      name: string;
      hash: string;
      expires_at: string;
      created_by: string;
      test_run_id?: string | null;
      test_machine_id?: string | null;
    }): ProvisionTokenRecord {
      return db
        .insert(provisionTokens)
        .values({ id: newId(), test_run_id: null, test_machine_id: null, ...input, used_at: null, created_at: now() })
        .returning()
        .get();
    },
    byHash(hash: string): ProvisionTokenRecord | undefined {
      return db.select().from(provisionTokens).where(eq(provisionTokens.hash, hash)).get();
    },
    /** Marks an unused token used; false when it was used already (single use, race-safe). */
    use(id: string, at: string): boolean {
      const r = db
        .update(provisionTokens)
        .set({ used_at: at })
        .where(and(eq(provisionTokens.id, id), sql`${provisionTokens.used_at} IS NULL`))
        .run();
      return r.changes > 0;
    },
    /** Drops tokens that expired before `before` (used or not). */
    prune(before: string): number {
      return db.delete(provisionTokens).where(lt(provisionTokens.expires_at, before)).run().changes;
    },
  };
}

export type ProbeRecord = typeof probes.$inferSelect;

/** Provisioning probes (task 503). */
export function probeRepository({ db, newId, now }: RepoContext) {
  return {
    create(
      input: Omit<ProbeRecord, 'id' | 'created_at' | 'last_seen_at' | 'inventory' | 'test_run_id' | 'test_machine_id'> &
        Partial<Pick<ProbeRecord, 'test_run_id' | 'test_machine_id'>>,
    ): ProbeRecord {
      return db
        .insert(probes)
        .values({
          id: newId(),
          test_run_id: null,
          test_machine_id: null,
          ...input,
          inventory: null,
          created_at: now(),
          last_seen_at: null,
        })
        .returning()
        .get();
    },
    get(id: string): ProbeRecord | undefined {
      return db.select().from(probes).where(eq(probes.id, id)).get();
    },
    byHash(hash: string): ProbeRecord | undefined {
      return db.select().from(probes).where(eq(probes.hash, hash)).get();
    },
    list(): ProbeRecord[] {
      return db.select().from(probes).orderBy(desc(probes.created_at), desc(probes.id)).all();
    },
    update(
      id: string,
      patch: Partial<Pick<ProbeRecord, 'inventory' | 'last_seen_at' | 'hostname' | 'os' | 'version' | 'arch'>>,
    ): void {
      db.update(probes).set(patch).where(eq(probes.id, id)).run();
    },
    delete(id: string): boolean {
      return db.delete(probes).where(eq(probes.id, id)).run().changes > 0;
    },
  };
}

export interface ApiTokenInput {
  name?: string;
  /** Hash of the secret (hashing is the auth module's job); the plaintext is never stored. */
  hash: string;
  scope: string;
  expires_at?: string | null;
}

const tokenMeta = {
  id: apiTokens.id,
  version: apiTokens.version,
  name: apiTokens.name,
  scope: apiTokens.scope,
  expires_at: apiTokens.expires_at,
  created_at: apiTokens.created_at,
  last_used_at: apiTokens.last_used_at,
};

/** API token metadata; the hash is only used for lookup and never returned. */
export function apiTokenRepository({ db, newId, now }: RepoContext) {
  // Every API call looks its token up (task 340): a prepared statement instead of building the query each time.
  const byHash = db
    .select(tokenMeta)
    .from(apiTokens)
    .where(eq(apiTokens.hash, sql.placeholder('hash')))
    .prepare();
  const byId = db
    .select(tokenMeta)
    .from(apiTokens)
    .where(eq(apiTokens.id, sql.placeholder('id')))
    .prepare();
  return {
    create(input: ApiTokenInput): ApiToken {
      return db
        .insert(apiTokens)
        .values({
          id: newId(),
          name: input.name ?? '',
          hash: input.hash,
          scope: input.scope,
          expires_at: input.expires_at ?? null,
          created_at: now(),
          last_used_at: null,
        })
        .returning(tokenMeta)
        .get();
    },

    get(id: string): ApiToken | undefined {
      return byId.get({ id });
    },

    findByHash(hash: string): ApiToken | undefined {
      return byHash.get({ hash });
    },

    list(filter: { scope?: string } = {}): ApiToken[] {
      return db
        .select(tokenMeta)
        .from(apiTokens)
        .where(filter.scope ? eq(apiTokens.scope, filter.scope) : undefined)
        .orderBy(asc(apiTokens.created_at), asc(apiTokens.id))
        .all();
    },

    update(id: string, patch: Partial<Pick<ApiToken, 'name' | 'expires_at'>>): ApiToken | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(apiTokens)
        .set({ ...values, ...bump() })
        .where(eq(apiTokens.id, id))
        .returning(tokenMeta)
        .get();
    },

    /** Records use at `at` (default: the repository clock). */
    touch(id: string, at: string = now()): void {
      db.update(apiTokens).set({ last_used_at: at }).where(eq(apiTokens.id, id)).run();
    },

    delete(id: string): boolean {
      return db.delete(apiTokens).where(eq(apiTokens.id, id)).run().changes > 0;
    },
  };
}

export type ConfigRepository = ReturnType<typeof configRepository>;
export type SecretRepository = ReturnType<typeof secretRepository>;
export type EventRepository = ReturnType<typeof eventRepository>;
export type PushSubscriptionRepository = ReturnType<typeof pushSubscriptionRepository>;
export type ApiTokenRepository = ReturnType<typeof apiTokenRepository>;

/** Persisted outbox consumer cursors (SPEC §17.3). */
export function outboxCursorRepository({ db, now }: RepoContext) {
  return {
    get(consumer: string): number | undefined {
      return db.select().from(outboxCursors).where(eq(outboxCursors.consumer, consumer)).get()?.seq;
    },
    set(consumer: string, seq: number): void {
      const updated_at = now();
      db.insert(outboxCursors)
        .values({ consumer, seq, updated_at })
        .onConflictDoUpdate({ target: outboxCursors.consumer, set: { seq, updated_at } })
        .run();
    },
    list(): { consumer: string; seq: number; updated_at: string }[] {
      return db.select().from(outboxCursors).orderBy(asc(outboxCursors.consumer)).all();
    },
  };
}

export type OutboxCursorRepository = ReturnType<typeof outboxCursorRepository>;

/** A pinned SSH host (task 323). */
export interface KnownHostRow {
  host: string;
  keys: string[];
  pending_keys: string[] | null;
  pinned_at: string;
  changed_at: string | null;
}

/** Pinned SSH host keys of git remotes (task 323). */
export function knownHostRepository({ db, now }: RepoContext) {
  return {
    get(host: string): KnownHostRow | undefined {
      return db.select().from(knownHosts).where(eq(knownHosts.host, host)).get();
    },
    list(): KnownHostRow[] {
      return db.select().from(knownHosts).orderBy(asc(knownHosts.host)).all();
    },
    /** Pins `keys` (first connect or an accepted change); clears a pending change. */
    pin(host: string, keys: string[]): KnownHostRow {
      const at = now();
      const existed = this.get(host) !== undefined;
      return db
        .insert(knownHosts)
        .values({ host, keys, pending_keys: null, pinned_at: at, changed_at: null })
        .onConflictDoUpdate({
          target: knownHosts.host,
          set: { keys, pending_keys: null, pinned_at: at, ...(existed ? { changed_at: null } : {}) },
        })
        .returning()
        .get();
    },
    /** Records keys the remote offers that differ from the pinned ones; null = it offers the pinned ones again. */
    setPending(host: string, keys: string[] | null): KnownHostRow | undefined {
      return db
        .update(knownHosts)
        .set({ pending_keys: keys, changed_at: keys ? now() : null })
        .where(eq(knownHosts.host, host))
        .returning()
        .get();
    },
    delete(host: string): boolean {
      return db.delete(knownHosts).where(eq(knownHosts.host, host)).run().changes > 0;
    },
  };
}

export type ProvisionSessionRecord = typeof provisionSessions.$inferSelect;

/** Provisioning sessions (task 509). */
export function provisionSessionRepository({ db, newId, now }: RepoContext) {
  return {
    create(
      input: Pick<ProvisionSessionRecord, 'probe_id' | 'created_by'> &
        Partial<Pick<ProvisionSessionRecord, 'run_id' | 'test_machine_id'>>,
    ): ProvisionSessionRecord {
      const at = now();
      return db
        .insert(provisionSessions)
        .values({
          id: newId(),
          test_machine_id: null,
          ...input,
          status: 'inspecting',
          run_id: input.run_id ?? null,
          plan: null,
          rejection: null,
          node_id: null,
          report: null,
          error: null,
          inbox_id: null,
          join_token_id: null,
          node_name: null,
          created_at: at,
          updated_at: at,
          ended_at: null,
        })
        .returning()
        .get();
    },
    get(id: string): ProvisionSessionRecord | undefined {
      return db.select().from(provisionSessions).where(eq(provisionSessions.id, id)).get();
    },
    list(): ProvisionSessionRecord[] {
      return db
        .select()
        .from(provisionSessions)
        .orderBy(desc(provisionSessions.created_at), desc(provisionSessions.id))
        .all();
    },
    update(
      id: string,
      patch: Partial<Omit<ProvisionSessionRecord, 'id' | 'probe_id' | 'created_by' | 'created_at' | 'updated_at'>>,
    ): ProvisionSessionRecord | undefined {
      return db
        .update(provisionSessions)
        .set({ ...patch, updated_at: now() })
        .where(eq(provisionSessions.id, id))
        .returning()
        .get();
    },
    /** Removes a session record (task VM-182). */
    delete(id: string): boolean {
      return db.delete(provisionSessions).where(eq(provisionSessions.id, id)).run().changes > 0;
    },
  };
}
