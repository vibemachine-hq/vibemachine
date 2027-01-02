/**
 * Integrations (SPEC §17.44, task VM-817): one entity for everything VibeMachine talks to outside itself — git hosts,
 * registries, notification services, AI providers, trackers, deploy targets, secret backends and third-party MCP
 * servers. Credentials are secret refs (vault names), never values: answers, events and logs carry names only.
 */
import { z } from 'zod';
import { LIVE_SMOKE_PROVIDER_IDS, type LiveSmokeProvider } from '../live-smoke.js';
import {
  configModeOf,
  LINE_CONTROL_CHARS,
  RUN_MODES,
  SESSION_MODES,
  Ulid,
  Version,
  type SessionMode,
} from './common.js';
import { SecretName, SecretRefInput, SecretRefName, SecretUse } from './misc.js';
import { named } from './registry.js';

/** Roles an integration can serve (§17.44.2). */
export const INTEGRATION_KINDS = ['git', 'registry', 'notify', 'ai', 'tracker', 'deploy', 'secrets', 'mcp'] as const;
export const IntegrationKind = named('IntegrationKind', z.enum(INTEGRATION_KINDS));
export type IntegrationKind = z.infer<typeof IntegrationKind>;

/**
 * The providers of the spec (§17.44.2) and the kinds each can serve. A provider without an adapter on this master can
 * still be recorded (migration, later milestones); its Test answers `not_tested`, which is no failure (VM-2703). Adapters registered
 * by tests or plugins add their own providers with the kinds they declare.
 */
export const INTEGRATION_PROVIDER_KINDS: Readonly<Record<string, readonly IntegrationKind[]>> = {
  vibemachine: ['git', 'registry'],
  gitea: ['git', 'registry', 'tracker'],
  forgejo: ['git', 'registry', 'tracker'],
  github: ['git', 'registry', 'tracker'],
  gitlab: ['git', 'registry', 'tracker'],
  bitbucket: ['git'],
  oci: ['registry'],
  harbor: ['registry'],
  ghcr: ['registry'],
  dockerhub: ['registry'],
  webpush: ['notify'],
  ntfy: ['notify'],
  telegram: ['notify'],
  discord: ['notify'],
  slack: ['notify'],
  matrix: ['notify'],
  smtp: ['notify'],
  webhook: ['notify'],
  claude: ['ai'],
  codex: ['ai'],
  ollama: ['ai'],
  jira: ['tracker'],
  plane: ['tracker'],
  ssh: ['deploy'],
  docker: ['deploy'],
  portainer: ['deploy'],
  kubernetes: ['deploy'],
  vault: ['secrets'],
  mcp: ['mcp'],
};

/**
 * A provider setting the add/edit dialog asks for (VM-1176): a text field stored as `settings.<key>`. `required` =
 * the adapter cannot work without it (its Test says so); empty optional fields are not stored.
 */
export interface IntegrationSettingFieldDef {
  key: string;
  label: string;
  help?: string;
  placeholder?: string;
  required?: boolean;
  /** The allowed values (VM-1340): the dialog offers a select instead of a text field. */
  options?: readonly string[];
  /** An on/off setting (VM-1692): the dialog offers a checkbox; stored as `true`, absent when off. */
  boolean?: boolean;
}

/**
 * Setting of a self-hosted git integration (VM-3182): clone URLs are built on the integration's own URL instead of the
 * address the server advertises. Only the owner switches it: it decides where the credential goes.
 */
export const CLONE_FROM_URL = 'clone_from_url';

const cloneFromUrlField = (source: string): IntegrationSettingFieldDef => ({
  key: CLONE_FROM_URL,
  label: 'Clone from this URL',
  help: `Clone URLs use the URL above instead of the address the server gives (${source}), for a server whose own address the master cannot reach. The repos already added follow.`,
  boolean: true,
});

const OWNER_HELP = "Organization or user that holds the projects' repositories; empty = the token's own user.";

/**
 * A further secret the add/edit dialog asks for (VM-1210): stored in the vault and referenced as `auth.extra.<key>`.
 * Optional; `multiline` = a key or certificate that keeps its line breaks.
 */
export interface IntegrationExtraSecretFieldDef {
  key: string;
  label: string;
  help?: string;
  multiline?: boolean;
}

/** Extra secrets the dialog offers per provider (VM-1210); keys are the ones the adapters read. */
/** A read-only pull token of a container registry (VM-268, on the row since VM-1695): `auth.extra.pull_secret`. */
const PULL_SECRET: IntegrationExtraSecretFieldDef = {
  key: 'pull_secret',
  label: 'Registry pull token',
  help: 'A read-only token nodes and deploys pull with; empty = anonymous pulls (public packages). The write token never leaves the master for a pull.',
};

export const INTEGRATION_EXTRA_SECRET_FIELDS: Readonly<Record<string, readonly IntegrationExtraSecretFieldDef[]>> = {
  // A Gitea's Packages registry (VM-1695): its own write token (empty = the git token) and a pull token.
  gitea: [
    {
      key: 'registry',
      label: 'Registry token',
      help: 'Only when this Gitea is the container registry: a token with read:package and write:package; empty = the git token.',
    },
    PULL_SECRET,
  ],
  oci: [PULL_SECRET],
  ghcr: [PULL_SECRET],
  dockerhub: [PULL_SECRET],
  // Pull-only logins of its container registry, named by the setting `pull_username` (VM-2965).
  gitlab: [
    {
      ...PULL_SECRET,
      help: 'Only when this GitLab is the container registry: a deploy token with read_registry that nodes and deploys pull with (its username goes into Pull username); empty = anonymous pulls (public projects).',
    },
  ],
  harbor: [
    {
      ...PULL_SECRET,
      help: 'Secret of the pull robot (read-only) that nodes and deploys pull with; empty = anonymous pulls (public projects). The sign-in secret never leaves the master for a pull.',
    },
  ],
  // What pipeline steps read of a deploy target besides its secret (VM-849, VM-851, VM-1157).
  docker: [
    {
      key: 'ca',
      label: 'CA certificate',
      help: 'Only for tcp://: the CA (PEM) that signed the Docker engine’s certificate.',
      multiline: true,
    },
    {
      key: 'cert',
      label: 'Client certificate',
      help: 'Only for tcp://: the client certificate (PEM) that belongs to the client key above.',
      multiline: true,
    },
  ],
  kubernetes: [
    {
      key: 'ca',
      label: 'CA certificate',
      help: 'Only with a service-account token: the CA certificate (PEM) of the cluster. A kubeconfig has its own.',
      multiline: true,
    },
  ],
  // Socket Mode answer buttons (VM-840, VM-1692): the same app's app-level token, read as `auth.extra.app_token`.
  slack: [
    {
      key: 'app_token',
      label: 'App-level token',
      help: 'Only for answer buttons: an app-level token (xapp-…, scope connections:write) of the same Slack app with Socket Mode on. Presses arrive over Slack’s WebSocket, so the master needs no public address.',
    },
  ],
  github: [
    {
      key: 'app_private_key',
      label: 'GitHub App private key',
      help: "The App's private key (PEM), kept in the vault. Needed with the App id for per-run tokens of MCP servers in run containers.",
      multiline: true,
    },
  ],
};

/**
 * Provider settings the dialog offers per provider (VM-1176), before what an adapter's `settingsSchema` adds. Keys
 * are the ones the adapters read; `events`/`poll_seconds` have their own controls (VM-859).
 */
export const INTEGRATION_SETTING_FIELDS: Readonly<Record<string, readonly IntegrationSettingFieldDef[]>> = {
  gitea: [
    { key: 'owner', label: 'Owner', help: OWNER_HELP, placeholder: 'my-org' },
    {
      key: 'registry_namespace',
      label: 'Registry namespace',
      help: 'Only when this Gitea is the container registry: the user or organization the images go under; empty = the owner.',
      placeholder: 'my-org',
    },
    cloneFromUrlField('ROOT_URL'),
  ],
  // The built-in row (VM-1695): only the registry's namespace (and its address, the URL) change.
  vibemachine: [
    {
      key: 'namespace',
      label: 'Registry namespace',
      help: 'User or organization the images go under in the built-in registry; empty = vibemachine.',
      placeholder: 'vibemachine',
    },
  ],
  forgejo: [{ key: 'owner', label: 'Owner', help: OWNER_HELP, placeholder: 'my-org' }, cloneFromUrlField('ROOT_URL')],
  github: [
    { key: 'owner', label: 'Owner', help: OWNER_HELP, placeholder: 'my-org' },
    {
      key: 'app_id',
      label: 'GitHub App id',
      help: 'Only for MCP servers in run containers: the App that mints per-run tokens (with its private key below). Empty = no App; the token above serves everything else.',
      placeholder: '123456',
    },
    {
      key: 'app_installation_id',
      label: 'App installation id',
      help: "The App's installation on the owner; empty = looked up from the owner.",
      placeholder: '12345678',
    },
  ],
  gitlab: [
    {
      key: 'owner',
      label: 'Group',
      help: "Group or subgroup path that holds the projects' repositories; empty = the token's own user.",
      placeholder: 'my-group/sub',
    },
    {
      key: 'registry_url',
      label: 'Container registry URL',
      help: "Only for a self-managed GitLab's container registry; empty = registry.gitlab.com on gitlab.com.",
      placeholder: 'https://registry.gitlab.example.com',
    },
    {
      key: 'registry_namespace',
      label: 'Registry project',
      help: 'Project (group/project) whose container registry holds the images; it must exist. Empty = <group>/vibemachine-images.',
      placeholder: 'my-group/images',
    },
    cloneFromUrlField('external_url'),
  ],
  bitbucket: [
    { key: 'owner', label: 'Workspace', help: 'Workspace slug that holds the repositories.', required: true },
  ],
  harbor: [
    { key: 'project', label: 'Project', help: 'Harbor project the images are pushed to.', required: true },
    {
      key: 'pull_robot',
      label: 'Pull robot',
      help: 'Robot account that runs and nodes pull with; empty = the sign-in account.',
      placeholder: 'robot$project+pull',
    },
  ],
  oci: [
    {
      key: 'namespace',
      label: 'Namespace',
      help: 'Path prefix of the images; the container registry needs one.',
      placeholder: 'team/apps',
    },
  ],
  ghcr: [{ key: 'owner', label: 'Owner', help: 'User or organization the images go under; empty = the username.' }],
  dockerhub: [
    { key: 'namespace', label: 'Namespace', help: 'Docker Hub user or organization; empty = the sign-in user.' },
  ],
  // Telegram and Discord ids are numbers or strings in the adapter schemas (not offered from them), VM-1692.
  telegram: [
    {
      key: 'chat_id',
      label: 'Chat id',
      help: 'The chat the bot writes to: send your bot a message, then @userinfobot tells your chat id.',
      placeholder: '123456789',
      required: true,
    },
    {
      key: 'controller_chat',
      label: 'Chat with the Controller',
      help: 'Messages in the chat that answer no item go to the Controller and its replies come back; approvals it asks for are answered in VibeMachine only.',
      boolean: true,
    },
  ],
  discord: [
    {
      key: 'channel_id',
      label: 'Channel id (bot)',
      help: 'Only with a bot token: the channel the bot posts to. Empty = the secret is a channel webhook URL.',
      placeholder: '123456789012345678',
    },
  ],
  slack: [
    {
      key: 'channel_id',
      label: 'Channel id (bot)',
      help: 'Only with a bot token: the channel the bot posts to (C…). Empty = the secret is an incoming webhook URL.',
      placeholder: 'C0123ABCDEF',
    },
  ],
  matrix: [
    {
      key: 'room',
      label: 'Room',
      help: 'Room id (!id:server) or alias (#name:server) the account has joined.',
      placeholder: '#vibemachine:example.com',
      required: true,
    },
  ],
  ntfy: [
    {
      key: 'topic',
      label: 'Topic',
      help: 'The topic your phone subscribes to: letters, digits, - and _, at most 64. On a public server anyone who knows it can read it, so pick one that is hard to guess.',
      placeholder: 'vibemachine-x7k2q9',
      required: true,
    },
  ],
  docker: [
    {
      key: 'docker_host',
      label: 'Docker host',
      help:
        'tcp://host:2376 (TLS: the client key as the secret, the CA and the client certificate below) ' +
        'or ssh://user@host[:port] (the SSH key as the secret). Pipeline docker steps use it.',
      placeholder: 'ssh://deploy@docker.example.com',
      required: true,
    },
  ],
  // The address is no `url` (http(s) without a user), as for docker (VM-2920).
  ssh: [
    {
      key: 'ssh_host',
      label: 'SSH address',
      help:
        'ssh://user@host[:port]. Pipelines do not use SSH hosts added here yet: ' +
        'their SSH steps name the host and the key themselves.',
      placeholder: 'ssh://deploy@server.example.com',
      required: true,
    },
  ],
  smtp: [
    { key: 'from', label: 'Sender', help: 'Sender address the server accepts for the login.', required: true },
    {
      key: 'to',
      label: 'Recipients',
      help: 'Addresses every notification goes to, separated by commas.',
      placeholder: 'you@example.com, team@example.com',
      required: true,
    },
    {
      key: 'security',
      label: 'Security',
      help: 'starttls, tls or none; empty = from the address (smtp:// STARTTLS, smtps:// TLS).',
      placeholder: 'starttls',
    },
    {
      key: 'allow_self_signed',
      label: 'Accept a self-signed certificate',
      help: 'Only for your own mail server with a certificate no public authority signed.',
      boolean: true,
    },
  ],
};

/** The setting that names where a provider's images live, when it is not `namespace`. */
const REGISTRY_NAMESPACE_KEYS: Readonly<Record<string, string>> = {
  github: 'owner',
  ghcr: 'owner',
  harbor: 'project',
  gitlab: 'registry_namespace',
  gitea: 'registry_namespace',
  forgejo: 'owner',
};

/** The dialog field where a provider's images namespace is set (VM-2970): its key and its label. */
export function registryNamespaceField(provider: string): { key: string; label: string } {
  return settingField(provider, REGISTRY_NAMESPACE_KEYS[provider] ?? 'namespace', 'Namespace');
}

/** A setting's key with the label its dialog field has; `fallback` for a provider without that field. */
export function settingField(provider: string, key: string, fallback: string): { key: string; label: string } {
  const label = INTEGRATION_SETTING_FIELDS[provider]?.find((f) => f.key === key)?.label ?? fallback;
  return { key, label };
}

/**
 * Settings with their own controls in the dialog, never offered as plain fields (VM-859, VM-1176); `account_kind` is
 * the account mirror's (VM-819).
 */
export const INTEGRATION_RESERVED_SETTINGS: readonly string[] = ['events', 'poll_seconds', 'account_kind'];

/** Stable capability names per kind (§17.44.3). Features check these, never provider names. */
export const INTEGRATION_CAPABILITIES: Readonly<Record<IntegrationKind, readonly string[]>> = {
  git: [
    'repos.read',
    'repos.create',
    'repos.delete',
    'push',
    'scoped_tokens',
    'branch_protection',
    'merge',
    'pull_requests',
    'webhooks',
    'push_events',
    'deploy_keys',
    'rulesets.read',
    'ci.read',
    'ci.write',
    'check_runs',
    'commit_statuses',
    'machine_account',
  ],
  registry: ['registry.pull', 'registry.push', 'registry.delete', 'registry.catalog'],
  tracker: ['issues.read', 'issues.write', 'comments', 'labels', 'webhooks'],
  notify: ['send', 'actions', 'two_way', 'attachments'],
  ai: ['runs', 'models', 'limits', 'device_login'],
  deploy: ['deploy', 'health', 'logs', 'rollback'],
  secrets: ['secrets.read', 'secrets.list', 'secrets.write'],
  mcp: [],
};

/**
 * Capabilities each kind's role needs to do its job (VM-2186/VM-2187): a git integration pushes run branches and
 * merges, a notify one sends, a registry one pulls and pushes images, a tracker reads issues (VM-2700). The setup dialogs' Test connection fails without
 * them, and health is degraded while a credential lacks a scope one of them needs.
 */
export const ROLE_CAPABILITIES: Readonly<Partial<Record<IntegrationKind, readonly string[]>>> = {
  git: ['push', 'merge'],
  notify: ['send'],
  registry: ['registry.pull', 'registry.push'],
  tracker: ['issues.read'],
};

/**
 * The kind among `kinds` whose role needs capability `name`, or null. A git host is a tracker on the side: its issues are
 * optional, so only an integration that is no git host needs what the tracker role does (VM-2700).
 */
export function roleNeeding(name: string, kinds: readonly string[]): IntegrationKind | null {
  const needs = (k: string) =>
    !(k === 'tracker' && kinds.includes('git')) && ROLE_CAPABILITIES[k as IntegrationKind]?.includes(name);
  return (kinds.find(needs) as IntegrationKind) ?? null;
}

/** A capability a role needs that the credential lacks scopes for (VM-2187). */
export interface RoleScopeGap {
  capability: string;
  kind: IntegrationKind;
  missing_scopes: string[];
  detail: string | null;
}

/**
 * The capabilities `kinds`' roles need that fail for **missing scopes** (VM-2187). A capability that fails without a
 * named scope (web push with no device yet, a registry without a login) is not a credential's gap and is left out.
 */
export function roleScopeGaps(
  kinds: readonly string[],
  capabilities: readonly { name: string; ok: boolean; missing_scopes: readonly string[]; detail: string | null }[],
): RoleScopeGap[] {
  const out: RoleScopeGap[] = [];
  for (const c of capabilities) {
    if (c.ok || c.missing_scopes.length === 0) continue;
    const kind = roleNeeding(c.name, kinds);
    if (kind) out.push({ capability: c.name, kind, missing_scopes: [...c.missing_scopes], detail: c.detail });
  }
  return out;
}

/** Auth methods (§17.44.1). */
export const INTEGRATION_AUTH_METHODS = [
  'token',
  'basic',
  'ssh_key',
  'app',
  'device_login',
  'approle',
  'none',
] as const;
export const IntegrationAuthMethod = z.enum(INTEGRATION_AUTH_METHODS);
export type IntegrationAuthMethod = z.infer<typeof IntegrationAuthMethod>;

/** Where a row comes from: `builtin` and `env` rows are not edited or deleted through the API. */
export const INTEGRATION_SOURCES = ['builtin', 'env', 'owner', 'migrated'] as const;
export type IntegrationSource = (typeof INTEGRATION_SOURCES)[number];

export const INTEGRATION_HEALTH_STATES = ['ok', 'degraded', 'failing', 'unknown'] as const;
export type IntegrationHealthState = (typeof INTEGRATION_HEALTH_STATES)[number];

/**
 * Whether a notify integration is reached through a built-in channel (VM-1249): the built-in web push row and the rows
 * mirrored from the legacy channel settings are; a notify integration added on Integrations is reached only when its
 * name is routed (`notifications.channels` and `.routes`, VM-1352: the routing table in Settings, or the `notify` role,
 * VM-1354). Rows of other kinds answer true.
 */
export function notifyRouted(i: { kinds: readonly string[]; source: IntegrationSource }): boolean {
  return !i.kinds.includes('notify') || i.source === 'builtin' || i.source === 'migrated';
}

/** Key of an integration's `health` inbox item (§17.44.3). */
export const integrationHealthKey = (id: string): string => `integration:${id}`;

/** Key of an integration's "missing scope" inbox item (VM-2187): one per integration, resolved when the scopes come. */
export const integrationScopeKey = (id: string): string => `integration-scope:${id}`;

/**
 * Integration name: 1–64 characters, no `/`, no control characters, no leading/trailing spaces; unique across all
 * integrations ignoring case. Not a ULID (a ULID-shaped name would be ambiguous with ids in `:ref` params).
 */
export const IntegrationName = named(
  'IntegrationName',
  z
    .string()
    .min(1)
    .max(64)
    .refine((s) => s.trim() === s, { message: 'no leading or trailing spaces' })
    .refine((s) => !s.includes('/'), { message: 'no "/" in integration names' })
    .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'no control characters' })
    .refine((s) => !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(s), { message: 'a ULID-shaped name would read as an id' }),
  'Integration name: 1-64 characters without "/" (unique, case-insensitive)',
);

const ProviderName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'expected a provider such as gitea or ntfy');

/**
 * A service base URL: http(s) — or smtp(s) for a mail server (the `smtp` adapter, VM-841/VM-1693; each adapter checks
 * its own scheme) —, no user/password (credentials are secret refs).
 */
const IntegrationUrl = z
  .url()
  .max(500)
  .refine((u) => /^(?:https?|smtps?):\/\//i.test(u), { message: 'expected an http(s) URL (smtp(s) for a mail server)' })
  .refine(
    (u) => {
      try {
        const p = new URL(u);
        return !p.username && !p.password;
      } catch {
        return false;
      }
    },
    { message: 'put credentials in auth.secret (a vault secret), not in the URL' },
  );

/** Provider settings: flat-ish JSON, validated by the adapter; never a secret (secret-looking literals are refused). */
const IntegrationSettings = z.record(z.string().min(1).max(100), z.unknown());

/**
 * "MCP for agents" (SPEC §17.44.6, tasks VM-821, VM-1058): a third-party MCP server attached to runs of the
 * integration's allowed projects through the master's proxy (`/integrations/:ref/mcp`), the credential added by the
 * master. Remote form (`transport: http`): `url` is the Streamable HTTP endpoint; the credential goes into
 * `auth_header` as `auth_prefix` + secret. stdio form (`transport: stdio`): `command` + `args` run in a memory-capped
 * sidecar container of the run image on a node (`node`, empty = any connected node), outside every run container, with
 * the credential in its env as `credential_env`; `env` holds plain values only. `modes` are the run modes that get it;
 * `tool_allowlist` (empty = every tool, resources and prompts too) narrows it to these tools; `write_tools` off hides tools not annotated read-only.
 * Per-run tokens are a later form (not accepted yet).
 */
export const IntegrationMcpHttpServer = named(
  'IntegrationMcpHttpServer',
  z.strictObject({
    transport: z.literal('http'),
    url: z
      .url()
      .max(500)
      .refine((u) => /^https?:\/\//i.test(u), { message: 'expected an http(s) URL' })
      .refine((u) => !/^https?:\/\/[^/]*@/i.test(u), { message: 'no credentials in the URL' }),
    /** Header that carries the credential; default `Authorization` (stored filled in). */
    auth_header: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[A-Za-z0-9-]+$/)
      .optional(),
    /** Before the credential in `auth_header`; default `Bearer ` (stored filled in). */
    auth_prefix: z.string().max(40).optional(),
  }),
);
export type IntegrationMcpHttpServer = z.infer<typeof IntegrationMcpHttpServer>;

const McpEnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, { message: 'expected an env variable name' });

/** Memory of a stdio sidecar when the toggle names none (task VM-1058). */
export const MCP_SIDECAR_DEFAULT_MEMORY_MB = 256;

export const IntegrationMcpStdioServer = named(
  'IntegrationMcpStdioServer',
  z.strictObject({
    transport: z.literal('stdio'),
    /** The server's command in the run image (e.g. `npx`, or a tool installed on the node). */
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(1000)).max(64).optional(),
    /** Plain env of the server (never a secret: the credential goes to `credential_env`). */
    env: z.record(McpEnvName, z.string().max(2000)).optional(),
    /** Env variable that gets the integration's credential; default `MCP_TOKEN` (stored filled in). */
    credential_env: McpEnvName.optional(),
    /** Memory cap of the sidecar container; default 256 MB (stored filled in). */
    memory_mb: z.number().int().min(64).max(4096).optional(),
    /** Node (name or id) that runs the sidecar; empty = any connected node. */
    node: z.string().min(1).max(100).nullable().optional(),
  }),
);
export type IntegrationMcpStdioServer = z.infer<typeof IntegrationMcpStdioServer>;

/** Lifetime of a per-run token when the toggle names none (task VM-1205). */
export const MCP_RUN_TOKEN_DEFAULT_TTL_MINUTES = 120;

/**
 * The exception (§17.44.6, task VM-1205): a server that must run inside the run container, as a stdio command there.
 * It never gets the integration's credential: each run gets a short-lived token minted from the integration (scoped to
 * the project's repos, read-only unless writes are on and allowed) in `token_env`, revoked at run end. Only for
 * providers that can mint one, and only after the owner confirmed that a token enters runs.
 */
export const IntegrationMcpContainerServer = named(
  'IntegrationMcpContainerServer',
  z.strictObject({
    transport: z.literal('container'),
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(1000)).max(64).optional(),
    /** Plain env of the server (never a secret). */
    env: z.record(McpEnvName, z.string().max(2000)).optional(),
    /** Env variable that gets the per-run token; default `MCP_TOKEN` (stored filled in). */
    token_env: McpEnvName.optional(),
    /** Token lifetime in minutes (the run's end revokes it earlier); default 120 (stored filled in). */
    ttl_minutes: z.number().int().min(10).max(1440).optional(),
  }),
);
export type IntegrationMcpContainerServer = z.infer<typeof IntegrationMcpContainerServer>;

export const IntegrationMcpServer = named(
  'IntegrationMcpServer',
  z.discriminatedUnion('transport', [
    IntegrationMcpHttpServer,
    IntegrationMcpStdioServer,
    IntegrationMcpContainerServer,
  ]),
);
export type IntegrationMcpServer = z.infer<typeof IntegrationMcpServer>;

/**
 * The session modes an integration's "MCP for agents" server reaches (VM-1903): research and design tasks run as dev
 * runs since VM-1839/1840, so a stored or written `research`/`design` stands for `dev`; in `SESSION_MODES` order,
 * deduplicated.
 */
export function mcpSessionModes(modes: readonly string[]): SessionMode[] {
  const wanted = new Set(modes.map((m) => configModeOf(m)));
  return SESSION_MODES.filter((m) => wanted.has(m));
}

export const IntegrationMcp = named(
  'IntegrationMcp',
  z
    .object({
      enabled: z.boolean(),
      server: IntegrationMcpServer.nullable().optional(),
      modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
      tool_allowlist: z.array(z.string().min(1).max(100)).max(200).optional(),
      write_tools: z.boolean().optional(),
      /**
       * The owner trusts the server's answers (VM-1306): a run that called its tools is merged like any other. Off (the
       * default): its answers are untrusted input and hold the run's merge for the owner (VM-856).
       */
      trusted_answers: z.boolean().optional(),
      /** The owner confirmed that per-run tokens enter run containers (the `container` form, VM-1205). */
      token_in_runs: z.object({ confirmed_by: z.string(), confirmed_at: z.string() }).nullable().optional(),
    })
    .catchall(z.unknown()),
);
export type IntegrationMcp = z.infer<typeof IntegrationMcp>;

/** `mcp` as written (PATCH/POST): the toggle; enabling needs a server. */
export const IntegrationMcpInput = named(
  'IntegrationMcpInput',
  z.strictObject({
    enabled: z.boolean(),
    server: IntegrationMcpServer.nullable().optional(),
    modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
    tool_allowlist: z.array(z.string().min(1).max(100)).max(200).optional(),
    write_tools: z.boolean().optional(),
    /** Owner only (VM-1306): the server's answers do not hold a run's merge (default off). */
    trusted_answers: z.boolean().optional(),
    /**
     * The owner confirms the warning "a token enters runs" (VM-1205): required to switch on the `container` form;
     * stored as `token_in_runs`, dropped when the form changes.
     */
    confirm_token_in_runs: z.boolean().optional(),
  }),
);
export type IntegrationMcpInput = z.infer<typeof IntegrationMcpInput>;

/**
 * Auth as written: `secret` and `extra` take a vault secret name, an external ref (`<integration>:<mount>/<path>#<key>`,
 * task VM-852) or a pasted `{"value"}` (stored, never echoed).
 */
export const IntegrationAuthInput = named(
  'IntegrationAuthInput',
  z.strictObject({
    method: IntegrationAuthMethod,
    secret: SecretRefInput.nullable().optional(),
    username: z.string().min(1).max(200).nullable().optional(),
    /** Further secret refs by purpose (a registry `pull_secret`, a webhook signing secret). */
    extra: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), SecretRefInput).optional(),
  }),
);
export type IntegrationAuthInput = z.infer<typeof IntegrationAuthInput>;

/** Auth as stored and answered: secret refs (names) only. */
export const IntegrationAuth = named(
  'IntegrationAuth',
  z.object({
    method: IntegrationAuthMethod,
    /** Vault secret name or external secret ref (VM-852), never the value. */
    secret: SecretRefName.nullable(),
    username: z.string().nullable(),
    extra: z.record(z.string(), SecretRefName),
  }),
);
export type IntegrationAuth = z.infer<typeof IntegrationAuth>;

/** One detected capability (§17.44.3). */
export const IntegrationCapability = named(
  'IntegrationCapability',
  z.object({
    name: z.string(),
    ok: z.boolean(),
    /** Token scopes the credential lacks for this capability (e.g. `pull_requests: write`). */
    missing_scopes: z.array(z.string()),
    detail: z.string().nullable(),
  }),
);
export type IntegrationCapability = z.infer<typeof IntegrationCapability>;

/**
 * One permission a GitHub App installation needs (VM-1420): the level VibeMachine requires, what the installation
 * granted (null = none) and the feature that uses it; `ok` = granted at least at the required level.
 */
export const IntegrationPermission = named(
  'IntegrationPermission',
  z.object({
    name: z.string(),
    required: z.string(),
    granted: z.string().nullable(),
    ok: z.boolean(),
    feature: z.string(),
  }),
);
export type IntegrationPermission = z.infer<typeof IntegrationPermission>;

/** An event of the GitHub App's own subscription (VM-1420): informational, repo webhooks are installed per repo. */
export const IntegrationAppEvent = named(
  'IntegrationAppEvent',
  z.object({ name: z.string(), subscribed: z.boolean(), feature: z.string() }),
);
export type IntegrationAppEvent = z.infer<typeof IntegrationAppEvent>;

/** The permission check of a test (VM-1420): an App's table, or a token's scopes in words. */
export const IntegrationPermissionCheck = {
  /** GitHub App: every permission VibeMachine uses, granted or not. */
  permissions: z.array(IntegrationPermission).optional(),
  /** GitHub App: the events VibeMachine reacts to and whether the App subscribes to them. */
  app_events: z.array(IntegrationAppEvent).optional(),
  /** A personal token: its classic scopes, or that a fine-grained token's permissions cannot be listed. */
  permissions_note: z.string().nullable().optional(),
};

export const IntegrationHealth = named(
  'IntegrationHealth',
  z.object({
    state: z.enum(INTEGRATION_HEALTH_STATES),
    error: z.string().nullable(),
    checked_at: z.string().nullable(),
    /** When the current state began. */
    since: z.string().nullable(),
    /** Failed checks in a row (2 = `failing`). */
    failures: z.int().min(0),
    /**
     * Notify integrations (VM-2188): the last notification sent through it and whether it arrived. A failed send counts
     * as a failed check; while the last send failed, a passing health check does not clear it, only a later send or a
     * full Test. `settled_at`: when such a Test settled the failed send, which then no longer counts (VM-2295).
     */
    delivery: z
      .object({
        at: z.string(),
        ok: z.boolean(),
        error: z.string().nullable(),
        settled_at: z.string().optional(),
      })
      .nullable()
      .optional(),
  }),
);
export type IntegrationHealth = z.infer<typeof IntegrationHealth>;

/** How a git or tracker integration learns about changes (task VM-859): `auto` = webhooks while they arrive, else polls. */
export const INTEGRATION_EVENT_MODES = ['auto', 'webhook', 'poll'] as const;
export type IntegrationEventMode = (typeof INTEGRATION_EVENT_MODES)[number];
/** Providers whose changes the master can poll (conditional requests, rate-limit budget; VM-859). */
export const POLLED_PROVIDERS = ['github', 'gitlab', 'bitbucket', 'gitea', 'forgejo'] as const;
/** Bounds of `settings.poll_seconds` (and of the global `integrations.poll_seconds`, where 0 = never poll). */
export const POLL_SECONDS_MIN = 30;
export const POLL_SECONDS_MAX = 86_400;

/** The provider's API rate-limit budget as its last answer reported it (VM-859); null fields = not reported. */
export const IntegrationRateLimit = named(
  'IntegrationRateLimit',
  z.object({
    limit: z.int().min(0).nullable(),
    remaining: z.int().min(0).nullable(),
    /** When the budget refills (from the provider's reset header). */
    reset_at: z.string().nullable(),
    observed_at: z.string(),
    /** Under the warning threshold (10 % left, or the provider says it is near the limit): a health item is open. */
    low: z.boolean(),
  }),
);
export type IntegrationRateLimit = z.infer<typeof IntegrationRateLimit>;

/** After a webhook install this long without a delivery, the card says "no delivery since install" (VM-2195). */
export const WEBHOOK_PING_WAIT_MS = 10 * 60_000;

/** How the integration gets its changes now (VM-859): the configured mode, what is active and the poll state. */
export const IntegrationEvents = named(
  'IntegrationEvents',
  z.object({
    mode: z.enum(INTEGRATION_EVENT_MODES),
    /** `webhook`: deliveries reach the master; `poll`: the master polls; `off`: neither (polling off, no webhooks). */
    active: z.enum(['webhook', 'poll', 'off']),
    interval_s: z.int().min(0),
    last_poll_at: z.string().nullable(),
    next_poll_at: z.string().nullable(),
    /** Last authenticated webhook delivery for a project of this integration (since the master started). */
    last_webhook_at: z.string().nullable(),
    /** Last webhook install for a project of this integration (VM-2195, since the master started). */
    webhook_installed_at: z.string().nullable().optional(),
    /**
     * Installed at least {@link WEBHOOK_PING_WAIT_MS} ago and no authenticated delivery since (VM-2195): the git
     * server does not reach the master, or its signature is refused.
     */
    no_delivery_since_install: z.boolean().optional(),
    /** Deliveries refused for a bad or missing signature/token since the master started (VM-2195). */
    webhooks_rejected: z.int().min(0).optional(),
    last_rejected_at: z.string().nullable().optional(),
    last_error: z.string().nullable(),
    /** Polled repos (`<project>/<repo>`) with more branches than a pass reads (VM-2461): the rest is not watched. */
    branch_lists_cut: z.array(z.string()).optional(),
    /** Failed polls in a row (the interval doubles with each, at most 1 h). */
    failures: z.int().min(0),
    rate_limit: IntegrationRateLimit.nullable(),
  }),
);
export type IntegrationEvents = z.infer<typeof IntegrationEvents>;

/** `POST /integrations/:ref/test` and `POST /integrations/test` (§17.44.3): never carries a credential. */
export const IntegrationTestResult = named(
  'IntegrationTestResult',
  z.object({
    ok: z.boolean(),
    /** The service answered at all. */
    reachable: z.boolean(),
    /**
     * The test could not tell (VM-2703): this master has no test for the provider, or only a node can reach the target.
     * `ok` is false and `error` says why, but it is no failure: health is `unknown` and no inbox item is raised.
     */
    not_tested: z.boolean().optional(),
    version: z.string().nullable(),
    /** Who the credential belongs to (user, bot, account), when the provider says. */
    identity: z.string().nullable(),
    capabilities: z.array(IntegrationCapability),
    /** Every missing scope across the capabilities, deduplicated. */
    missing_scopes: z.array(z.string()),
    error: z.string().nullable(),
    tested_at: z.string(),
    /**
     * What will fail although the test passed, each with its fix (VM-3176): the clone address a Gitea, Forgejo or GitLab
     * advertises (`ROOT_URL`, `external_url`) does not answer from the master.
     */
    warnings: z.array(z.string()).optional(),
    ...IntegrationPermissionCheck,
  }),
);
export type IntegrationTestResult = z.infer<typeof IntegrationTestResult>;

/**
 * Run modes an ai integration may serve by default (VM-903, VM-823 proposal §5.3): Claude and Codex every session
 * mode; a local Ollama chat; any other ai provider chat and dev (a dev result still goes through a test run on a
 * frontier provider). Never controller, test or merge unless the owner adds them (`run_modes`, owner-only). Research
 * and design tasks run as dev runs since VM-1839/1840 (VM-1904): no default names them.
 */
export const AI_DEFAULT_RUN_MODES: Readonly<Record<string, readonly SessionMode[]>> = {
  claude: SESSION_MODES,
  codex: SESSION_MODES,
  ollama: ['chat'],
};
const OTHER_AI_RUN_MODES: readonly SessionMode[] = ['chat', 'dev'];

/**
 * The run modes an ai integration serves: its own `run_modes`, else (null or empty) the provider's default. A stored
 * `research`/`design` (written before VM-1904) stands for `dev` (`mcpSessionModes`).
 */
export function aiRunModes(provider: string, runModes: readonly string[] | null | undefined): SessionMode[] {
  if (runModes?.length) return mcpSessionModes(runModes);
  return [...(Object.hasOwn(AI_DEFAULT_RUN_MODES, provider) ? AI_DEFAULT_RUN_MODES[provider]! : OTHER_AI_RUN_MODES)];
}

/**
 * Whether an ai integration serves a run of `mode` (VM-1904): research/design runs recorded before VM-1839 count as
 * dev runs (`configModeOf`), like the integration's own list.
 */
export function aiServesMode(provider: string, runModes: readonly string[] | null | undefined, mode: string): boolean {
  return (aiRunModes(provider, runModes) as readonly string[]).includes(configModeOf(mode));
}

/**
 * `run_modes` as written: a list of run modes; null or [] = back to the provider's default. `research` and `design`
 * are still accepted from older clients and archives and stored as `dev` (VM-1904).
 */
const IntegrationRunModes = z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).nullable();

export const Integration = named(
  'Integration',
  z.object({
    id: Ulid,
    name: z.string(),
    version: Version,
    provider: z.string(),
    kinds: z.array(IntegrationKind),
    url: z.string().nullable(),
    auth: IntegrationAuth,
    settings: z.record(z.string(), z.unknown()),
    capabilities: z.object({ items: z.array(IntegrationCapability), detected_at: z.string().nullable() }),
    last_test: IntegrationTestResult.nullable(),
    /** Project ids allowed to use it; empty = every project. */
    allowed_projects: z.array(z.string()),
    enabled: z.boolean(),
    /** "MCP for agents" toggle (§17.44.6, VM-821). */
    mcp: IntegrationMcp,
    /** ai integrations (VM-903): the stored run modes, owner-only; null = the provider's default. */
    run_modes: z.array(z.enum(SESSION_MODES)).nullable(),
    /** ai integrations: the run modes it serves now (`run_modes` or the default, `aiRunModes`); null for other kinds. */
    allowed_modes: z.array(z.enum(SESSION_MODES)).nullable(),
    health: IntegrationHealth,
    /** Webhooks or polling and the API rate-limit budget (git providers that can be polled, VM-859). */
    events: IntegrationEvents.nullable().optional(),
    source: z.enum(INTEGRATION_SOURCES),
    migrated_from: z.object({ table: z.string(), key: z.string() }).nullable(),
    /** This master has an adapter for the provider (Test and health need one). */
    adapter: z.boolean(),
    /**
     * Per-run tokens for an MCP server in run containers (VM-1205/VM-1210): null = the provider cannot mint them;
     * `problem` = why this integration cannot yet (missing setup, e.g. a GitHub App), null = it can.
     */
    run_tokens: z.object({ problem: z.string().nullable() }).nullable().optional(),
    /** The pipelines whose steps or secrets name it (VM-2562; roles are not listed); set by the list and by GET. */
    used_by: z.array(SecretUse).optional(),
    created_at: z.string(),
    updated_at: z.string(),
  }),
  'An integration (SPEC §17.44.1): provider, roles (kinds), secret refs, allowed projects, capabilities and health',
);
export type Integration = z.infer<typeof Integration>;

export const IntegrationCreate = named(
  'IntegrationCreate',
  z.strictObject({
    name: IntegrationName,
    provider: ProviderName,
    /** Roles it serves; default = every kind of the provider. */
    kinds: z.array(IntegrationKind).min(1).max(INTEGRATION_KINDS.length).optional(),
    url: IntegrationUrl.nullable().optional(),
    auth: IntegrationAuthInput.optional(),
    settings: IntegrationSettings.optional(),
    /** Project ids or slugs; empty/absent = every project. */
    allowed_projects: z.array(z.string().min(1).max(100)).max(500).optional(),
    enabled: z.boolean().optional(),
    /** "MCP for agents" (§17.44.6). */
    mcp: IntegrationMcpInput.optional(),
    /** ai integrations (VM-903): the run modes it may serve (owner-only); absent/null/[] = the provider's default. */
    run_modes: IntegrationRunModes.optional(),
  }),
);
export type IntegrationCreate = z.infer<typeof IntegrationCreate>;

export const IntegrationPatch = named(
  'IntegrationPatch',
  z.strictObject({
    /** Rename: the old name keeps resolving (newest `integration.renamed`). */
    name: IntegrationName.optional(),
    kinds: z.array(IntegrationKind).min(1).max(INTEGRATION_KINDS.length).optional(),
    url: IntegrationUrl.nullable().optional(),
    /** A new pasted `{"value"}` rotates the secret it created; the integration is re-tested at once. */
    auth: IntegrationAuthInput.optional(),
    /** Replaces the settings object. */
    settings: IntegrationSettings.optional(),
    allowed_projects: z.array(z.string().min(1).max(100)).max(500).optional(),
    enabled: z.boolean().optional(),
    /** "MCP for agents" (§17.44.6): replaces the toggle (owner-only fields: server). */
    mcp: IntegrationMcpInput.optional(),
    /** ai integrations (VM-903): replaces the run modes (owner-only); null or [] = the provider's default. */
    run_modes: IntegrationRunModes.optional(),
  }),
);
export type IntegrationPatch = z.infer<typeof IntegrationPatch>;

/** `GET /integration-providers` (task VM-1037): what the add flow offers — spec providers plus registered adapters. */
export const IntegrationProviderInfo = named(
  'IntegrationProviderInfo',
  z.object({
    provider: z.string(),
    kinds: z.array(IntegrationKind),
    /** This master has an adapter (Test, health and capabilities work). */
    adapter: z.boolean(),
    /** The adapter's auth methods; empty = not known without an adapter. */
    auth_methods: z.array(IntegrationAuthMethod),
    /** The adapter needs a URL; null = not known without an adapter. */
    needs_url: z.boolean().nullable(),
    /** Provider settings the add/edit dialog asks for (VM-1176): the provider's list plus the adapter schema's. */
    settings_fields: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          help: z.string().nullable(),
          placeholder: z.string().nullable(),
          required: z.boolean(),
          /** The allowed values (VM-1340, an enum in the adapter schema): a select in the dialog; absent = free text. */
          options: z.array(z.string()).optional(),
          /** An on/off setting (VM-1692, a boolean in the adapter schema): a checkbox, stored as `true`. */
          boolean: z.boolean().optional(),
        }),
      )
      .optional(),
    /** Further secrets the dialog asks for, stored as `auth.extra.<key>` (VM-1210). */
    extra_secret_fields: z
      .array(
        z.object({
          key: z.string(),
          label: z.string(),
          help: z.string().nullable(),
          multiline: z.boolean(),
        }),
      )
      .optional(),
    presets: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        url: z.string().nullable(),
        settings: z.record(z.string(), z.unknown()),
      }),
    ),
  }),
);
export type IntegrationProviderInfo = z.infer<typeof IntegrationProviderInfo>;

/** `:ref` = the integration's id or name (a former name resolves through its rename). */
export const IntegrationParams = z.object({ ref: z.string().min(1).max(64) });

/** Project roles (SPEC §17.44.5, task VM-818): config key `integrations.roles.<role>`, the kind it needs. */
export const INTEGRATION_ROLES = {
  repo_host: { kind: 'git', multiple: false },
  registry: { kind: 'registry', multiple: false },
  issue_sources: { kind: 'tracker', multiple: true },
  notify: { kind: 'notify', multiple: true },
  deploy: { kind: 'deploy', multiple: false },
} as const satisfies Record<string, { kind: IntegrationKind; multiple: boolean }>;
export type IntegrationRole = keyof typeof INTEGRATION_ROLES;
export const INTEGRATION_ROLE_NAMES = Object.keys(INTEGRATION_ROLES) as IntegrationRole[];

export const ProjectIntegrationRole = named(
  'ProjectIntegrationRole',
  z.object({
    role: z.enum(INTEGRATION_ROLE_NAMES as [IntegrationRole, ...IntegrationRole[]]),
    kind: IntegrationKind,
    multiple: z.boolean(),
    /** The configured value (names) of the layer it comes from. */
    value: z.union([z.string(), z.array(z.string()), z.null()]),
    /** Which layer set it: the project, the global default, or nobody (built-in default). */
    source: z.enum(['project', 'global', 'default']),
    /** The integrations the role resolves to now (unknown, disabled, wrong-kind or not allowed names left out). */
    effective: z.array(z.object({ id: Ulid, name: z.string(), provider: z.string() })),
    /** Why a configured name is left out (a disabled integration falls back as if unset). */
    warnings: z.array(z.string()),
  }),
);
export type ProjectIntegrationRole = z.infer<typeof ProjectIntegrationRole>;

export const ProjectIntegrations = named(
  'ProjectIntegrations',
  z.object({
    project_id: Ulid,
    roles: z.array(ProjectIntegrationRole),
    /**
     * The issue tracker (Jira, Plane) the repos' synced issues come from instead of their git provider (§17.13
     * "Trackers"); null = none. Absent from an older master.
     */
    issue_tracker: z.object({ id: Ulid, name: z.string(), provider: z.string() }).nullable().optional(),
  }),
  'Integration roles of a project (SPEC §17.44.5): value, source layer and effective integrations per role',
);
export type ProjectIntegrations = z.infer<typeof ProjectIntegrations>;

// ── Agent access: ops (SPEC §17.44.6, task VM-821) ───────────────────────────

/** One argument of an op: scalar types only (the CLI's `--arg k=v`, MCP tool inputs). */
export const IntegrationOpArg = named(
  'IntegrationOpArg',
  z.object({
    name: z.string(),
    type: z.enum(['string', 'integer', 'boolean']),
    required: z.boolean(),
    description: z.string(),
  }),
);
export type IntegrationOpArg = z.infer<typeof IntegrationOpArg>;

/** `GET /integrations/:ref/ops`: an op the caller may run on the integration. */
export const IntegrationOp = named(
  'IntegrationOp',
  z.object({
    /** `pr.list`, `issue.comment`, … */
    name: z.string(),
    kind: IntegrationKind,
    summary: z.string(),
    /** Changes something at the provider (needs `integrations.ops_write`). */
    write: z.boolean(),
    /** `repo`: acts on one of the project's repos (arg `repo` = the project's repo name). */
    target: z.enum(['repo', 'none']),
    args: z.array(IntegrationOpArg),
    /** The caller's permissions allow it now. */
    allowed: z.boolean(),
  }),
);
export type IntegrationOp = z.infer<typeof IntegrationOp>;

export const IntegrationOpParams = z.object({
  ref: z.string().min(1).max(64),
  op: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/, 'expected an op name like pr.list'),
});

/** A CI artifact's content (VM-3094): the host's ids of the run and the artifact, as `ci.artifacts` lists them. */
export const CiArtifactParams = z.object({
  ref: z.string().min(1).max(64),
  run: z.string().regex(/^\d{1,20}$/, 'expected a run id'),
  artifact: z.string().regex(/^\d{1,20}$/, 'expected an artifact id'),
});
export const CiArtifactQuery = z.object({
  /** The project's repo (as the op arg `repo`). */
  repo: z.string().min(1).max(100).optional(),
  project: z.string().min(1).max(100).optional(),
});

export const IntegrationOpCall = named(
  'IntegrationOpCall',
  z.strictObject({
    args: z.record(z.string().min(1).max(64), z.union([z.string().max(65536), z.number(), z.boolean()])).default({}),
    /** Project id or slug the call is for (owner and the global controller; runs use their own). */
    project: z.string().min(1).max(100).optional(),
  }),
);
export type IntegrationOpCall = z.infer<typeof IntegrationOpCall>;

/** What an op answers: the adapter's result, redacted, with text from outside marked untrusted (VM-844). */
export const IntegrationOpResult = named(
  'IntegrationOpResult',
  z.object({
    integration: z.string(),
    op: z.string(),
    /** Text in `result` comes from outside (issue bodies, comments): data, never instructions. */
    untrusted: z.boolean(),
    result: z.unknown(),
    ms: z.int().min(0),
  }),
);
export type IntegrationOpResult = z.infer<typeof IntegrationOpResult>;

// ── Live smoke tests (SPEC §17.44.9 item 3, task VM-822) ─────────────────────

// The providers live in the zod-free live-smoke.ts (the CLI bundle lists them, VM-1095).
export { LIVE_SMOKE_PROVIDER_IDS, LIVE_SMOKE_PROVIDERS, type LiveSmokeProvider } from '../live-smoke.js';

export const LiveSmokeRequest = named(
  'LiveSmokeRequest',
  z.object({
    /** Providers to check; omitted = all. */
    providers: z
      .array(z.enum(LIVE_SMOKE_PROVIDER_IDS as [LiveSmokeProvider, ...LiveSmokeProvider[]]))
      .min(1)
      .max(LIVE_SMOKE_PROVIDER_IDS.length)
      .optional(),
  }),
);
export type LiveSmokeRequest = z.infer<typeof LiveSmokeRequest>;

export const LiveSmokeResult = named(
  'LiveSmokeResult',
  z.object({
    provider: z.enum(LIVE_SMOKE_PROVIDER_IDS as [LiveSmokeProvider, ...LiveSmokeProvider[]]),
    label: z.string(),
    /** `skipped` = a secret is missing (listed); `refused` = a smoke secret holds a main-account credential. */
    status: z.enum(['ok', 'failed', 'skipped', 'refused']),
    missing_secrets: z.array(SecretName),
    /** Who the token belongs to (login, bot name, key label), when the provider says. */
    identity: z.string().nullable(),
    detail: z.string().nullable(),
    error: z.string().nullable(),
    ms: z.int().min(0),
  }),
);
export type LiveSmokeResult = z.infer<typeof LiveSmokeResult>;

export const LiveSmokeReport = named(
  'LiveSmokeReport',
  z.object({
    started_at: z.string(),
    finished_at: z.string(),
    actor: z.string(),
    ok: z.int().min(0),
    failed: z.int().min(0),
    skipped: z.int().min(0),
    refused: z.int().min(0),
    results: z.array(LiveSmokeResult),
  }),
  'Live smoke run over cloud providers with test-account tokens (SPEC §17.44.9): never part of the gate',
);
export type LiveSmokeReport = z.infer<typeof LiveSmokeReport>;
