/** Remaining SPEC §4.11 entities: secrets, push subscriptions, schedules, MCP catalog, global config. */
import { z } from 'zod';
import {
  BodyText,
  NameText,
  NonEmptyString,
  Provider,
  RUN_MODES,
  Timestamp,
  TitleText,
  Ulid,
  WorkMode,
  Version,
} from './common.js';
import { cronProblem } from '../config/cron.js';
import { named } from './registry.js';
import { parseExternalSecretRef } from './secret-ref.js';
import { ConfigOverridesSchema, type ConfigOverrides } from '../config/schema.js';

/** Global config document: an override layer on top of the SPEC §5 defaults (config module). */
export const GlobalConfig = named('GlobalConfig', ConfigOverridesSchema, 'Global configuration layer (SPEC §5)');
export type GlobalConfig = ConfigOverrides;

/**
 * Secret names double as the environment variable a run receives (SPEC §8), so they must be valid env var names.
 */
export const SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const SecretName = named(
  'SecretName',
  z.string().regex(SECRET_NAME_PATTERN),
  'Secret name (= environment variable name in runs)',
);
/** Maximum secret value length (bytes of UTF-8 are not counted separately; 64 KiB of characters). */
export const SECRET_VALUE_MAX = 65_536;

/**
 * What references a vault secret (task VM-65): `kind` + `id` identify the user (`git_provider` + its name, `account` +
 * its name, …), `label` is what the UI shows ("git provider gitea-home").
 */
export const SecretUse = named(
  'SecretUse',
  z.object({ kind: z.string(), id: z.string(), label: z.string() }),
  'Something that references a vault secret or an integration',
);
export type SecretUse = z.infer<typeof SecretUse>;

/** Secret metadata; values are write-only and never returned. */
export const Secret = named(
  'Secret',
  z.object({
    name: SecretName,
    version: Version,
    /** Project ids allowed to use the secret; empty = none (global use only by privileged jobs). */
    project_ids: z.array(Ulid),
    /**
     * `<kind>:<id>` of the user whose pasted value created this secret (inline secrets, task VM-65); null = created by
     * hand (`POST /secrets`). A new value pasted into the same field rotates this secret.
     */
    created_for: z.string().nullable(),
    /** Who references it now (git providers, accounts, …); set on API responses. Unused + auto-created = removable. */
    used_by: z.array(SecretUse).optional(),
    created_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type Secret = z.infer<typeof Secret>;

/** `POST /secrets` — creates or replaces a secret (the value is write-only). */
export const SecretPut = named(
  'SecretPut',
  z.object({
    name: SecretName,
    value: z.string().min(1).max(SECRET_VALUE_MAX),
    /** Project ULIDs or slugs allowed to use it (stored as ULIDs). Kept on replace when omitted. */
    project_ids: z.array(NonEmptyString).optional(),
  }),
);
export type SecretPut = z.input<typeof SecretPut>;

/**
 * `PATCH /secrets/:name` (task VM-105) — renames a secret: every reference (settings, accounts, git providers, repo and
 * mirror credentials, automations, MCP env/headers) follows in the same transaction, or the rename is refused (409)
 * with the users it cannot rewrite. The value is re-encrypted under the new name and never leaves the master.
 */
export const SecretPatch = named('SecretPatch', z.strictObject({ name: SecretName }));
export type SecretPatch = z.input<typeof SecretPatch>;

/**
 * A field that takes a secret (inline secrets, task VM-65): the name of an existing vault secret (`"NAME"` or
 * `{"secret": "NAME"}`) or a value pasted in place (`{"value": "…"}`, write-only). A value is stored in the vault under
 * a generated name scoped to what uses it; the API keeps and returns only the name, never the value. A new value for
 * the same field rotates the secret it created.
 */
export const SecretInput = named(
  'SecretInput',
  z.union([
    SecretName,
    z.strictObject({ secret: SecretName }),
    z.strictObject({ value: z.string().trim().min(1).max(SECRET_VALUE_MAX) }),
  ]),
  'Vault secret name, {"secret": name} or {"value": pasted value} (stored in the vault, never echoed)',
);
export type SecretInput = z.infer<typeof SecretInput>;

export { EXTERNAL_SECRET_REF_PATTERN, parseExternalSecretRef, type ExternalSecretRefParts } from './secret-ref.js';

export const ExternalSecretRef = named(
  'ExternalSecretRef',
  z.string().refine((s) => parseExternalSecretRef(s) !== null, {
    message: 'expected <integration>:<mount>/<path>#<key>',
  }),
  'External secret ref <integration>:<mount>/<path>#<key> (a key of a Vault KV v2 secret)',
);

/** A secret ref: a vault secret name or an external ref into a `secrets` integration (VM-852). */
export const SecretRefName = named(
  'SecretRefName',
  z.union([SecretName, ExternalSecretRef]),
  'Vault secret name or external secret ref <integration>:<mount>/<path>#<key>',
);
export type SecretRefName = z.infer<typeof SecretRefName>;

/** {@link SecretInput} that also takes an external secret ref by name (integration credentials, VM-852). */
export const SecretRefInput = named(
  'SecretRefInput',
  z.union([
    SecretRefName,
    z.strictObject({ secret: SecretRefName }),
    z.strictObject({ value: z.string().trim().min(1).max(SECRET_VALUE_MAX) }),
  ]),
  'Vault secret name or external ref, {"secret": ref} or {"value": pasted value} (stored in the vault, never echoed)',
);
export type SecretRefInput = z.infer<typeof SecretRefInput>;

/** Auto-created secrets a change left unused (`deleted`: removed now because the caller asked to). */
export const UnusedSecrets = named(
  'UnusedSecrets',
  z.object({
    /** Auto-created secrets nothing references any more (offer to delete them). */
    unused_secrets: z.array(SecretName),
    /** The ones deleted by this request (`delete_secret=true`). */
    deleted_secrets: z.array(SecretName),
  }),
);
export type UnusedSecrets = z.infer<typeof UnusedSecrets>;

/** `POST /secrets/cleanup`: deletes auto-created secrets nothing references (`dry_run` only lists them). */
export const SecretCleanup = named(
  'SecretCleanup',
  z.object({
    dry_run: z.boolean().optional(),
    /** Only these (VM-2836): the names a preview listed. One that is in use, made by hand or gone is left out. */
    names: z.array(SecretName).min(1).max(5000).optional(),
  }),
);
export type SecretCleanup = z.infer<typeof SecretCleanup>;

/*
 * Moving the vault to another master (task VM-1481): the owner exports every vault secret into one file encrypted with
 * a key derived from a passphrase (scrypt → AES-256-GCM) and imports it on the new master. Only the envelope below is
 * readable without the passphrase: names, values, projects and the count are all inside `data`.
 */

/** Shortest passphrase the master accepts for a secrets file. */
export const SECRETS_PASSPHRASE_MIN = 12;
/** File suffix the CLI and the UI use: `secrets.vibem-secrets`. */
export const SECRETS_FILE_SUFFIX = '.vibem-secrets';
const Passphrase = z
  .string()
  .min(SECRETS_PASSPHRASE_MIN, `the passphrase needs at least ${SECRETS_PASSPHRASE_MIN} characters`)
  .max(1024);

/** The encrypted secrets file (JSON). `data` = base64url(iv 12 B | GCM tag 16 B | ciphertext); the AAD is the header. */
export const SecretsFile = named(
  'SecretsFile',
  z.object({
    format: z.literal('vibem-secrets'),
    version: z.literal(1),
    created_at: Timestamp,
    kdf: z.object({
      name: z.literal('scrypt'),
      /** CPU/memory cost (a power of two), block size and parallelism; checked against limits on import. */
      n: z.number().int().positive(),
      r: z.number().int().positive(),
      p: z.number().int().positive(),
      salt: z.string().min(16).max(128),
    }),
    cipher: z.literal('aes-256-gcm'),
    data: z.string().min(1),
  }),
  'Secrets file of `POST /secrets/export`: passphrase-encrypted vault secrets (names, values, project scopes)',
);
export type SecretsFile = z.infer<typeof SecretsFile>;

/** `POST /secrets/export`. */
export const SecretsExportRequest = named('SecretsExportRequest', z.object({ passphrase: Passphrase }));
export type SecretsExportRequest = z.infer<typeof SecretsExportRequest>;

export const SecretsExportResult = named(
  'SecretsExportResult',
  z.object({
    file: SecretsFile,
    /** Secrets in the file. */
    count: z.number().int(),
    /** Master-generated keys left out (a new master makes its own). */
    skipped: z.array(SecretName),
    /** Stored but not decryptable with this master's key: left out. */
    unreadable: z.array(SecretName),
  }),
);
export type SecretsExportResult = z.infer<typeof SecretsExportResult>;

/** `POST /secrets/import`: `replace` overwrites existing names (default: they are skipped). */
export const SecretsImportRequest = named(
  'SecretsImportRequest',
  z.object({
    file: SecretsFile,
    passphrase: z.string().min(1).max(1024),
    dry_run: z.boolean().optional(),
    replace: z.boolean().optional(),
  }),
);
export type SecretsImportRequest = z.infer<typeof SecretsImportRequest>;

export const SecretsImportItem = named(
  'SecretsImportItem',
  z.object({
    name: SecretName,
    action: z.enum(['create', 'replace', 'skip']),
    /**
     * Why it is skipped: `exists` (no `replace`), `system` (a key the master generates itself) or `missing_project`
     * (the SSH deploy key of a project that is not here).
     */
    reason: z.enum(['exists', 'system', 'missing_project']).optional(),
    /** Slugs of the projects it is scoped to on this master; for a deploy key, its project. */
    projects: z.array(z.string()),
    /** Projects of the old master not found here (by slug, then id): the secret is imported without them (a deploy key not at all). */
    missing_projects: z.array(z.string()),
  }),
);
export type SecretsImportItem = z.infer<typeof SecretsImportItem>;

export const SecretsImportResult = named(
  'SecretsImportResult',
  z.object({
    dry_run: z.boolean(),
    items: z.array(SecretsImportItem),
    created: z.number().int(),
    replaced: z.number().int(),
    skipped: z.number().int(),
  }),
);
export type SecretsImportResult = z.infer<typeof SecretsImportResult>;

// PushSubscription: schemas/push.ts (task 86).

/**
 * What a schedule does when it fires (task 104). Every fire also publishes a `schedule.fired` event, so automation
 * rules (`when: {events: ["schedule.fired"], if: {"data.schedule.name": "nightly"}}`) can add scripts or webhooks;
 * `event` does nothing else. Project actions need a project schedule; a global one may only ask in the inbox or fire.
 */
export const ScheduleAction = named(
  'ScheduleAction',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('create_task'),
      title: TitleText,
      description: BodyText.optional(),
      priority: z.int().min(0).max(3).optional(),
    }),
    z.object({ kind: z.literal('inbox'), title: TitleText, context: BodyText.optional() }),
    z.object({
      kind: z.literal('start_run'),
      /** Omitted = the scheduler's choice (merge → due test → dev). */
      mode: z.enum(['dev', 'test', 'merge']).optional(),
    }),
    z.object({ kind: z.literal('event') }),
    z.object({
      /**
       * Run one of the project's runbooks (task 457). Its `policy` decides: `ask` (default) opens an inbox question
       * Run / Skip / Snooze first, `auto` runs it at once.
       */
      kind: z.literal('runbook'),
      runbook_id: Ulid,
      inputs: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.string().max(2000)).optional(),
    }),
    z.object({
      /**
       * Live smoke tests of cloud providers (task VM-822, SPEC §17.44.9): global schedules only, e.g. nightly.
       * `providers` = a subset of `LIVE_SMOKE_PROVIDERS` (checked by the master); omitted = all.
       */
      kind: z.literal('integration_smoke'),
      providers: z
        .array(z.string().regex(/^[a-z][a-z0-9]{0,39}$/))
        .min(1)
        .max(40)
        .optional(),
    }),
  ]),
);
export type ScheduleAction = z.infer<typeof ScheduleAction>;
export const SCHEDULE_ACTION_KINDS = [
  'create_task',
  'inbox',
  'start_run',
  'event',
  'runbook',
  'integration_smoke',
] as const;

/** Five-field cron (`0 3 * * *`) or a shortcut (`@daily`), evaluated in the owner's timezone (`schedule.timezone`). */
export const CronText = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .superRefine((v, ctx) => {
    const problem = cronProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

export const Schedule = named(
  'Schedule',
  z.object({
    id: Ulid,
    version: Version,
    /** null = global schedule. */
    project_id: Ulid.nullable(),
    name: NameText,
    cron: z.string(),
    action: ScheduleAction,
    enabled: z.boolean(),
    last_run_at: Timestamp.nullable(),
    /** Outcome of the last fire: `succeeded`, `failed` (see `last_error`) or `skipped` (project paused/deleted). */
    last_status: z.enum(['succeeded', 'failed', 'skipped']).nullable(),
    last_error: z.string().nullable(),
    /** Next fire in UTC (null while disabled or when the expression never fires). */
    next_run_at: Timestamp.nullable(),
    /** Who created it (`owner`, `controller:<project>`). */
    created_by: z.string(),
    created_at: Timestamp,
  }),
  'Cron-like recurring action (SPEC §17.38)',
);
export type Schedule = z.infer<typeof Schedule>;

export const ScheduleCreate = named(
  'ScheduleCreate',
  z.object({
    /** Project id or slug; omitted = global. */
    project: z.string().min(1).max(200).optional(),
    name: NameText,
    cron: CronText,
    action: ScheduleAction,
    enabled: z.boolean().optional(),
  }),
);
export type ScheduleCreate = z.infer<typeof ScheduleCreate>;

export const SchedulePatch = named(
  'SchedulePatch',
  z.object({
    name: NameText.optional(),
    cron: CronText.optional(),
    action: ScheduleAction.optional(),
    enabled: z.boolean().optional(),
  }),
);
export type SchedulePatch = z.infer<typeof SchedulePatch>;

export const MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const;
export const McpTransport = named('McpTransport', z.enum(MCP_TRANSPORTS));
export type McpTransport = z.infer<typeof McpTransport>;

/** `arch`/`sha256` keys of a `binary` install: the Linux asset per arch, the darwin one (task VM-2169). */
const BINARY_ARCH_KEYS = ['arm64', 'amd64', 'darwin-arm64', 'darwin-amd64'] as const;

/** How a stdio server gets onto a node (task 136; installing is task 137). `preinstalled`: in the run image. */
export const MCP_INSTALL_KINDS = ['npx', 'uvx', 'pip', 'docker', 'binary', 'preinstalled'] as const;
export const McpInstall = named(
  'McpInstall',
  z.object({
    kind: z.enum(MCP_INSTALL_KINDS),
    /** npm/PyPI package, docker image or download URL (not for `preinstalled`). */
    package: z.string().min(1).max(500).optional(),
    /** Pinned version (tag, semver); required for every kind but `preinstalled` and `binary` URLs that pin it. */
    version: z.string().min(1).max(100).optional(),
    /**
     * `binary` (task 291): `package` is an https URL template of the release asset with `{version}` and `{arch}`;
     * `arch` maps the node's architecture (`arm64`, `amd64`) to the `{arch}` value (default: the same name). Integrity
     * is required: `sha256` per architecture (hex) and/or `checksums`, an https URL template of a `sha256sum`-format
     * file listing the asset. `member` is the file inside a `.tar.gz`/`.tgz`/`.zip` asset (default: the command); a
     * plain asset is the binary itself. Installed as `bin/<command>`.
     * macOS host runs (task VM-2169) install the darwin asset: the template needs `{os}` (`os` maps `linux`/`darwin`
     * to its value, default the same name), and `arch`/`sha256` take `darwin-arm64`/`darwin-amd64` keys for it (the
     * plain keys are the Linux asset's); a template without `{os}` is a Linux-only server.
     */
    arch: z.partialRecord(z.enum(BINARY_ARCH_KEYS), z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/)).optional(),
    os: z.partialRecord(z.enum(['linux', 'darwin']), z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/)).optional(),
    sha256: z.partialRecord(z.enum(BINARY_ARCH_KEYS), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
    checksums: z.string().min(1).max(500).optional(),
    member: z
      .string()
      .regex(/^[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}$/)
      .refine((m) => !m.split('/').includes('..'), 'no .. in member')
      .optional(),
  }),
);
export type McpInstall = z.infer<typeof McpInstall>;

/** MCP server names: rendered as config keys and `mcp__<name>__<tool>` tool prefixes. */
export const MCP_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/**
 * `{{secret:NAME}}` in env/header values: a vault secret, resolved only into the session env (task 136). NAME may also
 * be an external ref `<integration>:<mount>/<path>#<key>` (VM-1217; check it with {@link parseExternalSecretRef}); the
 * node gets it under {@link secretEnvName}.
 */
export const MCP_SECRET_REF =
  /\{\{secret:([A-Za-z_][A-Za-z0-9_]{0,127}|[^\s/#{}:]{1,64}:[A-Za-z0-9_.-]{1,128}\/[A-Za-z0-9_.@=+/-]{1,400}#[A-Za-z0-9_.@=+-]{1,256})\}\}/g;

/** FNV-1a (32 bit) as 8 hex digits: a short, stable tag (no crypto: shared code runs in the browser too). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * The session env name a secret ref is delivered under (VM-1217): a vault secret name is its own env name; an external
 * ref becomes `VIBEM_EXT_<INTEGRATION>_<KEY>_<hash of the ref>` (readable, unique per ref), since `{{secret:…}}` is
 * rendered as `${…}` on the node.
 */
export function secretEnvName(ref: string): string {
  const p = parseExternalSecretRef(ref);
  if (!p) return ref;
  const part = (v: string, max: number) =>
    v
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, max);
  return ['VIBEM_EXT', part(p.integration, 32), part(p.key, 32), fnv1a(ref).toUpperCase()].filter(Boolean).join('_');
}

/** An env/header value as a node renders it (VM-1217): external `{{secret:<ref>}}` → `{{secret:<env name>}}`. */
export function nodeSecretRefs(value: string): string {
  return value.replace(MCP_SECRET_REF, (m: string, ref: string) =>
    parseExternalSecretRef(ref) ? `{{secret:${secretEnvName(ref)}}}` : m,
  );
}

export const McpServer = named(
  'McpServer',
  z.object({
    name: NonEmptyString,
    version: Version,
    transport: McpTransport,
    command: z.string().nullable(),
    args: z.array(z.string()),
    url: z.string().nullable(),
    /** Name of the secret it needs, if any. */
    needs_secret: z.string().nullable(),
    default_modes: z.array(WorkMode),
    description: z.string(),
    /** Providers it is rendered for. */
    providers: z.array(Provider),
    /**
     * Env of the server process: literals, `${VAR}` references to the run env or `{{secret:NAME}}` vault references
     * (delivered to the session over the node channel; never a secret value).
     */
    env: z.record(z.string(), z.string()),
    /** Preinstalled in `vibemachine-run`, seeded by the master. */
    builtin: z.boolean(),
    /** `global` (every project may enable it) or `project` (only `project_id`; task 136). */
    scope: z.enum(['global', 'project']),
    project_id: Ulid.nullable(),
    install: McpInstall.nullable(),
    /** HTTP headers of http/sse servers; values like `env` (`Bearer {{secret:API_TOKEN}}`). */
    headers: z.record(z.string(), z.string()),
    /** Disabled servers are never rendered, even when a mode enables them. */
    enabled: z.boolean(),
    /** Only these tools are exposed (empty: all); limits context cost. */
    tool_allowlist: z.array(z.string()),
    /** Resource caps of the server process. */
    resources: z.object({ memory_mb: z.int().min(16).max(65_536).optional() }),
    notes: z.string(),
    /**
     * Where the entry comes from: absent = the catalog; `integration:<name>` = generated from an integration's "MCP for
     * agents" toggle (SPEC §17.44.6, task VM-821), read-only here and changed through the integration.
     */
    source: z.string().optional(),
  }),
  'MCP catalog entry (SPEC §13)',
);
export type McpServer = z.infer<typeof McpServer>;

/**
 * An env/header value on write (inline secrets, task VM-67): the text (literal, `${VAR}`, `{{secret:NAME}}`), or a
 * secret pasted in place (`{"value"}`, owner only; stored as `MCP_<SERVER>_<KEY>` and kept as `{{secret:…}}` — an
 * auth scheme such as `Bearer ` stays in the header) or picked (`{"secret": "NAME"}` = `{{secret:NAME}}`).
 */
export const McpValueInput = z.union([
  z.string().max(4096),
  z.strictObject({ value: z.string().trim().min(1).max(4096) }),
  /** A vault secret name or an external ref (VM-1217). */
  z.strictObject({ secret: SecretRefName }),
]);
export type McpValueInput = z.infer<typeof McpValueInput>;
const McpEnvMap = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'env names are env var names'), McpValueInput)
  .refine((m) => Object.keys(m).length <= 64, { message: 'at most 64 entries' });
const McpHeaderMap = z
  .record(z.string().regex(/^[A-Za-z0-9-]{1,128}$/, 'header names are tokens'), McpValueInput)
  .refine((m) => Object.keys(m).length <= 64, { message: 'at most 64 entries' });

/** Writable fields of an owner-defined server (`POST /mcp`, `PATCH /mcp/:name`). */
const McpServerFields = z.object({
  transport: McpTransport,
  description: z.string().max(2000),
  providers: z.array(Provider).min(1).max(2),
  install: McpInstall.nullable(),
  command: z.string().min(1).max(500).nullable(),
  args: z.array(z.string().max(2000)).max(64),
  env: McpEnvMap,
  url: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .nullable(),
  headers: McpHeaderMap,
  default_modes: z.array(WorkMode).max(8),
  enabled: z.boolean(),
  tool_allowlist: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)).max(256),
  resources: z.object({ memory_mb: z.int().min(16).max(65_536).optional() }),
  notes: z.string().max(4000),
});

/** `POST /mcp` — an owner-defined server; `project` (slug or id) makes it project-only. */
export const McpServerCreate = named(
  'McpServerCreate',
  McpServerFields.partial()
    .extend({
      name: z.string().regex(MCP_NAME_PATTERN, 'lowercase letters, digits, "_" and "-" (max 64)'),
      transport: McpTransport,
      project: z.string().min(1).max(100).optional(),
    })
    .strict(),
);
export type McpServerCreate = z.input<typeof McpServerCreate>;

/**
 * `PATCH /mcp/:name` (If-Match) — any writable field; built-in entries keep their command/url/transport and name.
 * `name` renames an owner-defined entry (task VM-104): config `mcp.<mode>` lists follow, the old name still resolves.
 */
export const McpServerPatch = named(
  'McpServerPatch',
  McpServerFields.partial()
    .extend({ name: z.string().regex(MCP_NAME_PATTERN, 'lowercase letters, digits, "_" and "-" (max 64)').optional() })
    .strict(),
);
export type McpServerPatch = z.input<typeof McpServerPatch>;

/**
 * `POST /mcp/import` — Claude Code `.mcp.json` (`{"mcpServers": {…}}` or the bare map) or Codex `config.toml`
 * (`[mcp_servers.<name>]` blocks). Literal secrets found in env/headers are moved to the vault as
 * `MCP_<NAME>_<KEY>` and replaced by `{{secret:…}}`; `dry_run` (the default) only previews — the confirmation step.
 */
export const McpImportRequest = named(
  'McpImportRequest',
  z
    .object({
      text: z
        .string()
        .min(1)
        .max(256 * 1024),
      format: z.enum(['claude', 'codex']).optional(),
      project: z.string().min(1).max(100).optional(),
      dry_run: z.boolean().default(true),
      /** Replace entries that already exist (built-ins never). */
      replace: z.boolean().default(false),
    })
    .strict(),
);
export type McpImportRequest = z.input<typeof McpImportRequest>;

export const McpImportResult = named(
  'McpImportResult',
  z.object({
    format: z.enum(['claude', 'codex']),
    dry_run: z.boolean(),
    /** Parsed entries (secret values already replaced by `{{secret:…}}`). */
    servers: z.array(McpServerCreate),
    /** Secrets detected in the input: stored in the vault unless `dry_run` (values never returned). */
    secrets: z.array(z.object({ server: z.string(), field: z.string(), secret: z.string() })),
    /** Names created/replaced (empty on dry runs). */
    created: z.array(z.string()),
    /** Entries not imported, with why (exists, built-in, unsupported transport, …). */
    skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
  }),
);
export type McpImportResult = z.infer<typeof McpImportResult>;

/** `GET /projects/:id/mcp?mode=&provider=` — the MCP servers a run of the project gets (task 40). */
export const ProjectMcpQuery = named(
  'ProjectMcpQuery',
  z.object({
    mode: z.enum(RUN_MODES),
    provider: Provider.optional(),
    /** Node name or id: leave out servers whose latest check failed on this node (task 137). */
    node: z.string().min(1).max(200).optional(),
  }),
);
export type ProjectMcpQuery = z.input<typeof ProjectMcpQuery>;

export const ProjectMcp = named(
  'ProjectMcp',
  z.object({
    project_id: Ulid,
    mode: z.enum(RUN_MODES),
    provider: Provider.nullable(),
    /** Catalog entries enabled for the mode (config `mcp.<mode>`), in config order. */
    servers: z.array(McpServer),
    /** Enabled names missing from the catalog. */
    missing: z.array(z.string()),
    /** Enabled entries not rendered for the provider. */
    not_for_provider: z.array(z.string()),
    /** Enabled names whose catalog entry is disabled, or project-only for another project. */
    disabled: z.array(z.string()),
    /**
     * Enabled entries left out because their latest check failed (task 137): on the `node` of the query, or — without
     * one — on every node that checked them.
     */
    failing: z.array(z.string()),
    /** Estimated tokens the tool schemas of `servers` add to every session (largest successful check per server). */
    schema_tokens: z.int(),
    /** Servers in `servers` without a successful check (not in `schema_tokens`). */
    unchecked: z.array(z.string()),
    /**
     * Where the default list's repo host server came from (VM-1666): `gitea` kept for a Gitea repo host, or why it was
     * dropped (another host — its integration's MCP toggle adds its own server —, or none). Absent when the mode's
     * list is not the default one.
     */
    repo_host: z.string().optional(),
  }),
);
export type ProjectMcp = z.infer<typeof ProjectMcp>;

/** The latest check of an MCP server on a node (task 137, SPEC §13 "Check"). */
export const McpCheck = named(
  'McpCheck',
  z.object({
    name: z.string(),
    node_id: Ulid,
    node_name: z.string(),
    ok: z.boolean(),
    /**
     * False = "not checkable here" (VM-3083): the server did not answer, but the node has no run image of its project,
     * so this is no failure and runs still get the server. Always true when `ok`.
     */
    checkable: z.boolean(),
    tools: z.array(z.string()),
    /** Estimated tokens the tool schemas add to every session. */
    schema_tokens: z.int(),
    ms: z.int(),
    error: z.string().nullable(),
    /** Env entries left out of the check: `${VAR}` run-env references, secrets not sent over an insecure channel. */
    skipped_env: z.array(z.string()),
    checked_at: Timestamp,
  }),
);
export type McpCheck = z.infer<typeof McpCheck>;

/** `POST /mcp/:name/check` */
export const McpCheckRequest = named(
  'McpCheckRequest',
  z.object({
    /** Node name or id; default every connected node. */
    node: z.string().min(1).max(200).optional(),
  }),
);
export type McpCheckRequest = z.infer<typeof McpCheckRequest>;

export const McpCheckList = named('McpCheckList', z.object({ name: z.string(), checks: z.array(McpCheck) }));
export type McpCheckList = z.infer<typeof McpCheckList>;
