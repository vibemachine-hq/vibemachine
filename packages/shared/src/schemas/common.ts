import { z } from 'zod';
import { named } from './registry.js';

/** Crockford base32 ULID (26 chars, case-insensitive on input, canonical upper case). */
export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$/;
export const Ulid = named('Ulid', z.string().regex(ULID_PATTERN), 'ULID identifier');
export type Ulid = z.infer<typeof Ulid>;

/** UTC ISO-8601 timestamp, e.g. `2026-11-24T10:00:00.000Z`. */
export const Timestamp = named('Timestamp', z.iso.datetime(), 'UTC ISO-8601 timestamp');
export type Timestamp = z.infer<typeof Timestamp>;

/** Project slug: immutable folder name. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const Slug = named('Slug', z.string().regex(SLUG_PATTERN), 'Immutable project slug (= folder name)');
export type Slug = z.infer<typeof Slug>;

/** Immutable per-project task key prefix (SPEC §4.1), e.g. `SM`. */
export const KEY_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,9}$/;
export const KeyPrefix = named('KeyPrefix', z.string().regex(KEY_PREFIX_PATTERN), 'Immutable task key prefix, e.g. SM');
export type KeyPrefix = z.infer<typeof KeyPrefix>;

/** Short per-project task key, e.g. `SM-123`. */
export const TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;
export const TaskKey = named('TaskKey', z.string().regex(TASK_KEY_PATTERN), 'Per-project task key, e.g. SM-123');
export type TaskKey = z.infer<typeof TaskKey>;

/** Task reference accepted in paths and links: ULID or task key. */
export const TaskRef = z.union([Ulid, TaskKey]);
export type TaskRef = z.infer<typeof TaskRef>;

/** Arbitrary JSON object (config overrides, heartbeats, event payloads). */
export const JsonObject = named('JsonObject', z.record(z.string(), z.unknown()), 'Arbitrary JSON object');
export type JsonObject = z.infer<typeof JsonObject>;

/** String map (labels). */
export const StringMap = z.record(z.string(), z.string());

export const NonEmptyString = z.string().trim().min(1);

/** Input length limits for free text (task 124): names, titles and long bodies (descriptions, notes). */
export const TEXT_LIMITS = { name: 100, title: 200, body: 65_536 } as const;
/** Short non-empty name (project, token, prompt). */
export const NameText = NonEmptyString.max(TEXT_LIMITS.name);
/** Non-empty one-line title (task, milestone, inbox item). */
export const TitleText = NonEmptyString.max(TEXT_LIMITS.title);
/** Long free text (descriptions, notes, definition of done). */
export const BodyText = z.string().max(TEXT_LIMITS.body);

/** Response of endpoints that only acknowledge (deletes, fire-and-forget actions). */
export const OkResponse = named('OkResponse', z.object({ ok: z.literal(true) }));
export type OkResponse = z.infer<typeof OkResponse>;

/** List envelope used by every collection endpoint. */
export function listOf<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item) });
}

/**
 * Boolean query flag: accepts `1|0|true|false` (query strings) and real booleans (typed client), yields a boolean.
 */
export const QueryFlag = z
  .union([z.boolean(), z.enum(['1', '0', 'true', 'false'])])
  .transform((v) => v === true || v === '1' || v === 'true');

/** Modes a run can have (SPEC §4.6). */
export const RUN_MODES = ['dev', 'test', 'merge', 'controller', 'chat'] as const;
/** Modes the scheduler picks for unattended runs (config `modes`). */
export const WORK_MODES = ['dev', 'test', 'merge'] as const;
export const WorkMode = named('WorkMode', z.enum(WORK_MODES));
export type WorkMode = z.infer<typeof WorkMode>;

export const PROVIDERS = ['claude', 'codex'] as const;
export const Provider = named('Provider', z.enum(PROVIDERS));
export type Provider = z.infer<typeof Provider>;
