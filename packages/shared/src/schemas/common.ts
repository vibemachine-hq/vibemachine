import { z } from 'zod';
import { KEY_PREFIX_PATTERN } from '../format/key-prefix.js';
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
export { KEY_PREFIX_PATTERN };
export const KeyPrefix = named('KeyPrefix', z.string().regex(KEY_PREFIX_PATTERN), 'Immutable task key prefix, e.g. SM');
export type KeyPrefix = z.infer<typeof KeyPrefix>;

/** Short per-project task key, e.g. `SM-123`. */
export const TASK_KEY_PATTERN = /^[A-Z][A-Z0-9]*-\d+$/;
export const TaskKey = named('TaskKey', z.string().regex(TASK_KEY_PATTERN), 'Per-project task key, e.g. SM-123');
export type TaskKey = z.infer<typeof TaskKey>;

/**
 * Task reference accepted in paths and links: ULID or task key, case-insensitive on input and normalised to upper
 * case (keys and ULIDs are stored upper-case; task 208).
 */
export const TASK_REF_PATTERN = /^(?:[0-9A-HJKMNP-TV-Z]{26}|[A-Z][A-Z0-9]*-\d+)$/;
export const TaskRef = named(
  'TaskRef',
  z.string().trim().toUpperCase().regex(TASK_REF_PATTERN, { error: 'expected a task key like ALP-1 or a task ULID' }),
  'Task key (e.g. SM-123) or task ULID, case-insensitive',
);
export type TaskRef = z.infer<typeof TaskRef>;

/** Arbitrary JSON object (config overrides, heartbeats, event payloads). */
export const JsonObject = named('JsonObject', z.record(z.string(), z.unknown()), 'Arbitrary JSON object');
export type JsonObject = z.infer<typeof JsonObject>;

/** String map (labels). */
export const StringMap = z.record(z.string(), z.string());

export const NonEmptyString = z.string().trim().min(1);

/** Input length limits for free text (task 124): names, titles and long bodies (descriptions, notes). */
export const TEXT_LIMITS = { name: 100, title: 200, body: 65_536, label: 50, labels: 50 } as const;
/**
 * Control characters that must never be stored in one-line text (task 125): C0 (incl. NUL, ESC, CR/LF, BEL), DEL,
 * C1 (incl. CSI U+009B), the Unicode line/paragraph separators and the bidi embedding/override/isolate controls
 * (U+202A–202E, U+2066–2069, task 129). Names and titles are printed one per line by the CLI and read in terminals;
 * an escape sequence could rewrite the terminal, a bidi override could disguise the text.
 */
// eslint-disable-next-line no-control-regex
export const LINE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** Control characters rejected in multi-line bodies: as above, but tab, LF and CR are allowed. */
// eslint-disable-next-line no-control-regex
export const BODY_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const NO_CONTROL = { message: 'Must not contain control characters' } as const;

/** One-line text: trimmed, non-empty, at most `max` characters, no control characters. */
export function lineText(max: number) {
  return NonEmptyString.max(max).refine((s) => !LINE_CONTROL_CHARS.test(s), NO_CONTROL);
}

/** Short non-empty name (project, token, prompt). */
export const NameText = lineText(TEXT_LIMITS.name);
/** Non-empty one-line title (task, milestone, inbox item). */
export const TitleText = lineText(TEXT_LIMITS.title);
/** Short one-line label (task labels, requirement label keys/values, device names, model names). */
export const LabelText = lineText(TEXT_LIMITS.label);
/** Label map with one-line keys and values, at most 50 entries (task requirements). */
export const LabelMap = z
  .record(LabelText, LabelText)
  .refine((m) => Object.keys(m).length <= TEXT_LIMITS.labels, { message: `At most ${TEXT_LIMITS.labels} entries` });

/** Long free text (descriptions, notes, definition of done); tab/LF/CR allowed, other control characters not. */
export const BodyText = z
  .string()
  .max(TEXT_LIMITS.body)
  .refine((s) => !BODY_CONTROL_CHARS.test(s), NO_CONTROL);

/** Response of endpoints that only acknowledge (deletes, fire-and-forget actions). */
/** Entity version for optimistic concurrency (SPEC §17.1): starts at 1, +1 on every change; sent as `ETag`. */
export const Version = named('Version', z.int().positive(), 'Entity version (optimistic concurrency, SPEC §17.1)');

export const OkResponse = named('OkResponse', z.object({ ok: z.literal(true) }));
export type OkResponse = z.infer<typeof OkResponse>;

/**
 * List envelope used by every collection endpoint (SPEC §17.21): one page of items and the cursor of the next page
 * (`null` on the last page). With `?fields=` the items carry only the listed fields.
 */
export function listOf<T extends z.ZodType>(item: T) {
  return z.object({
    items: z.array(item),
    next_cursor: z.string().nullable().describe('Cursor of the next page (`?cursor=`); null on the last page'),
  });
}

/**
 * Boolean query flag: accepts `1|0|true|false` (query strings) and real booleans (typed client), yields a boolean.
 */
export const QueryFlag = z
  .union([z.boolean(), z.enum(['1', '0', 'true', 'false'])])
  .transform((v) => v === true || v === '1' || v === 'true');

/** Task types (SPEC §4.3). */
export const TASK_TYPES = ['feature', 'bug', 'chore', 'research', 'design', 'test', 'merge', 'request'] as const;

/** Modes a run can have (SPEC §4.6). */
export const RUN_MODES = ['dev', 'test', 'merge', 'controller', 'chat', 'research', 'design'] as const;
/** Modes the scheduler picks for unattended runs (config `modes`). */
export const WORK_MODES = ['dev', 'test', 'merge'] as const;
export const WorkMode = named('WorkMode', z.enum(WORK_MODES));
export type WorkMode = z.infer<typeof WorkMode>;
/**
 * Side modes (VM-112, SPEC §6.2.1): unattended modes that run beside the project's work slot, each on its own task
 * type with its own slot, config (`modes.<mode>`), path guard and harness: `research` and `design` (VM-521).
 */
export const SIDE_MODES = ['research', 'design'] as const;
export const SideMode = named('SideMode', z.enum(SIDE_MODES));
export type SideMode = z.infer<typeof SideMode>;
/** Every unattended mode with a config profile: the work modes and the side modes. */
export const SCHEDULED_MODES = [...WORK_MODES, ...SIDE_MODES] as const;
export type ScheduledMode = (typeof SCHEDULED_MODES)[number];
/**
 * Session modes with per-mode config lists (`mcp.<mode>`, `skills.<mode>`): the work modes plus controller and chat
 * sessions, in display order (VM-262: one list for every per-mode setting in the UI). Research and design are task
 * types of dev runs (VM-1727/VM-1840): they have no per-mode config of their own.
 */
export const SESSION_MODES = [...WORK_MODES, 'controller', 'chat'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];
export const isSideMode = (mode: string): mode is SideMode => (SIDE_MODES as readonly string[]).includes(mode);
/**
 * Why a run start names `research` or `design` as its mode (VM-1905, like the CLI's refusal of VM-1841): they are task
 * types of dev runs (VM-1727), not run modes. Null for any other mode.
 */
export function sideModeStartHint(mode: string): string | null {
  if (!isSideMode(mode)) return null;
  return (
    `${mode} is a task type, not a run mode: ${mode} tasks run in dev runs, which follow the task type's rules ` +
    `(task_types.${mode}). Start the task (\`task: <KEY>\`, its type decides) or a run in mode dev.`
  );
}
/**
 * The config mode of a run mode (VM-1840): research and design runs recorded before VM-1839 read the dev settings
 * (research and design have no per-mode config any more); every other mode is its own.
 */
export function configModeOf<M extends string>(mode: M): Exclude<M, SideMode> | 'dev' {
  return (isSideMode(mode) ? 'dev' : mode) as Exclude<M, SideMode> | 'dev';
}

/** Run providers. Gemini and OpenRouter were removed (VM-1726): see {@link REMOVED_PROVIDERS}. */
export const PROVIDERS = ['claude', 'codex'] as const;
export const Provider = named('Provider', z.enum(PROVIDERS));
export type Provider = z.infer<typeof Provider>;

/** The other provider (VM-1675: the limit fallback's column of the model table), or null for an unknown one. */
export function otherProvider(provider: string): Provider | null {
  if (!(PROVIDERS as readonly string[]).includes(provider)) return null;
  return PROVIDERS.find((p) => p !== provider) ?? null;
}

/**
 * Provider ids as people read them (VM-734, VM-1832): every UI label and message names a provider through this map
 * or {@link providerName}, so a new provider gets its name in one place (the `Record<Provider, …>` type insists).
 */
export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { claude: 'Claude', codex: 'Codex' };
/** {@link PROVIDER_NAMES} for any string: unknown ids (a removed provider in run history) show as written. */
export const providerName = (id: string): string => (PROVIDER_NAMES as Readonly<Record<string, string>>)[id] ?? id;

/**
 * Providers VibeMachine no longer runs (VM-1726, owner decision 2026-12-13): stored configs, accounts and integrations
 * naming them are migrated with a notice; run history keeps them as it was.
 */
export const REMOVED_PROVIDERS = ['gemini', 'openrouter'] as const;
export const isRemovedProvider = (value: unknown): boolean =>
  typeof value === 'string' && (REMOVED_PROVIDERS as readonly string[]).includes(value);

/** Whether an MCP server whose `providers` list is `providers` is configured for a run of `provider`. */
export function mcpServesProvider(providers: readonly string[], provider: string): boolean {
  return providers.includes(provider);
}

/**
 * The provider a model name evidently belongs to (task 317): Claude names (`claude-*`, the CLI aliases `opus`,
 * `sonnet`, `haiku`, `fable`, `default`) and OpenAI/Codex names (`gpt-*`, `o<digit>*`, `codex-*`). Unknown names
 * (custom or future models) return null and are taken as they are.
 */
export function modelProvider(model: string): Provider | null {
  const m = model.trim().toLowerCase();
  if (/^claude-/.test(m) || /^(opus|sonnet|haiku|fable|default)(\[.*\])?$/.test(m)) return 'claude';
  if (/^(gpt-|codex-|o\d)/.test(m)) return 'codex';
  return null;
}

/** A git author name (VM-1337): printable, nothing that breaks a gitconfig value or an ident line. */
// eslint-disable-next-line no-control-regex
export const GIT_IDENTITY_NAME = /^[^\x00-\x1f\x7f<>"\\]+$/;
/** A git author e-mail (VM-1337): one `@`, a dotted domain, no spaces, quotes, backslashes or < >. */
export const GIT_IDENTITY_EMAIL =
  /^[^\s@<>"\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
