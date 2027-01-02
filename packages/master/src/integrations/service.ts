/**
 * Integrations (SPEC §17.44, task VM-817): CRUD with secret refs and allowed projects, Test connection through the
 * provider's adapter (capabilities and missing scopes), and the periodic health check that raises one `health` inbox
 * item per failing integration (key `integration:<id>`) and resolves it on recovery.
 *
 * Credentials: rows, answers, events and logs carry vault secret names only. Values are revealed in memory for one
 * adapter call and scrubbed from everything the adapter answers (errors, versions, identities, details).
 */
import { maskUrlSecrets } from '../server-environment.js';
import {
  aiRunModes,
  aiServesMode,
  CLONE_FROM_URL,
  mcpSessionModes,
  WORK_MODES,
  type Config,
  INTEGRATION_PROVIDER_KINDS,
  INTEGRATION_RESERVED_SETTINGS,
  INTEGRATION_EXTRA_SECRET_FIELDS,
  INTEGRATION_SETTING_FIELDS,
  type IntegrationSettingFieldDef,
  INTEGRATION_ROLE_NAMES,
  INTEGRATION_ROLES,
  POLLED_PROVIDERS,
  type IntegrationRole,
  type JsonObject,
  type Repo,
  type ProjectIntegrationRole,
  type ProjectIntegrations,
  integrationHealthKey,
  integrationScopeKey,
  roleScopeGaps,
  type RoleScopeGap,
  type ExtensionRegistry,
  type Integration,
  type SecretUse,
  type IntegrationAdapter,
  type IntegrationAuth,
  type IntegrationAuthInput,
  type IntegrationCapability,
  type IntegrationConfig,
  type TrackerSource,
  type IntegrationCreate,
  type IntegrationEvents,
  type IntegrationHealth,
  type IntegrationHealthOutcome,
  type IntegrationKind,
  IntegrationMcpServer,
  MCP_SIDECAR_DEFAULT_MEMORY_MB,
  MCP_RUN_TOKEN_DEFAULT_TTL_MINUTES,
  type IntegrationMcpInput,
  type IntegrationPatch,
  type RunMode,
  type SessionMode,
  type IntegrationProviderInfo,
  type IntegrationTestOutcome,
  type IntegrationTestResult,
  parseExternalSecretRef,
  type SecretRefInput,
  type UnusedSecrets,
  maskValues,
} from '@vibem/shared';
import { z, type ZodType } from 'zod';
import type { Repositories } from '../db/index.js';
import { newId } from '../db/ids.js';
import { UNKNOWN_HEALTH, type IntegrationRow } from '../db/repositories/integrations.js';
import { integrationByName } from './by-name.js';
import { swapRoleNames } from './role-names.js';
import { pipelineIntegrationNames, renameStepIntegration } from '../pipelines/integration-names.js';
import { renameInConfig } from '../config/rename-refs.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { cloneSourceChanged, remoteMoves, type CloneSource, type RemoteMove } from '../git/clone-remotes.js';
import { clonesFromUrl } from '../git/clone-host.js';
import type { GitProvider } from '../git/provider.js';
import type { GitIntegrationHost, GitIntegrationHosts } from '../git/providers.js';
import { HealthItems } from '../inbox/health.js';
import { channelRow } from '../push/channel-rows.js';
import { registryRowProblem } from '../registry/of-row.js';
import { NOTIFY_SETTING_CHANNELS, type NotifySettingChannel } from './notify-channels-migration.js';
import { looksSecret } from '../mcp/service.js';
import { eventSettingProblems } from './git-poll.js';
import { gitHostName, LEGACY_CREATE_PROVIDERS, type LegacyBridge } from './legacy-bridge.js';
import {
  ExternalSecrets,
  secretInputName,
  secretNameFrom,
  type InlineSecrets,
  type SecretVault,
} from '../secrets/index.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Longest error/detail text kept from an adapter. */
const TEXT_MAX = 2000;
const MASK = '***';

export interface IntegrationServiceDeps {
  repos: Pick<Repositories, 'integrations' | 'projects' | 'inbox'> &
    Partial<Pick<Repositories, 'events' | 'config' | 'pipelines' | 'repos'>>;
  /** Adapters by provider (extension kind `adapter`). */
  registry: ExtensionRegistry;
  vault?: Pick<SecretVault, 'get' | 'reveal'>;
  /** Resolves pasted values into auto-named vault secrets (task VM-65); absent = names only. */
  inline?: InlineSecrets;
  events?: EventBus;
  /** The master's redactor (known secret values and shapes); `own` values are replaced by `mask` in the same pass. */
  redact?: (text: string, own?: readonly string[], mask?: string) => string;
  /** `integrations.secret_cache_seconds` of the global config (VM-852; default 60). */
  secretCacheSeconds?: () => number;
  /** Registers a value read from an external secret backend with the master's redactor (VM-852). */
  registerSecret?: (value: string) => void;
  /** `integrations.health_minutes` of the global config (0 = off). */
  healthMinutes?: () => number;
  /** Whether an outage item already stands for the integration's server (task VM-3123): no second item then. */
  outageReported?: (row: IntegrationRow) => boolean;
  now?: () => number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * An integration was renamed (`to`) or removed (null), after the change (VM-1352): settings that name it follow
   * (notification targets).
   */
  onNameChange?: (row: IntegrationRow, from: string, to: string | null) => void;
}

/** Who reads: a project controller sees only integrations its project may use. */
export interface IntegrationViewer {
  projectId?: string | null;
}

/**
 * The "scope" a registry lacks when it refuses anonymous pulls and has no (working) pull token (VM-2191): not a token
 * scope but a credential to add, so it is worded apart.
 */
export const PULL_TOKEN_GAP = 'pull token';

/**
 * The health error of role scope gaps (VM-2187): `missing scope write:repository (push, git)`; a missing pull token
 * (VM-2191) reads `nodes will not be able to pull: add a pull token`.
 */
export function scopeGapText(gaps: readonly RoleScopeGap[]): string {
  const pull = gaps.filter((g) => g.missing_scopes.includes(PULL_TOKEN_GAP));
  const rest = gaps
    .map((g) => ({ ...g, missing_scopes: g.missing_scopes.filter((s) => s !== PULL_TOKEN_GAP) }))
    .filter((g) => g.missing_scopes.length);
  const parts: string[] = [];
  if (pull.length) parts.push(pull[0]!.detail ?? 'nodes will not be able to pull: add a pull token');
  if (rest.length) {
    const scopes = [...new Set(rest.flatMap((g) => g.missing_scopes))];
    const needs = [...new Set(rest.map((g) => `${g.capability}, ${g.kind}`))];
    parts.push(`missing scope${scopes.length === 1 ? '' : 's'} ${scopes.join(', ')} (${needs.join('; ')})`);
  }
  return parts.join('; ');
}

/**
 * The URL as answers, events and texts show it (VM-3027): a git provider's may come from `VIBEM_GITEA_URL` with a
 * password or a token in it. The others are edited here, so their form needs the URL as it is stored.
 */
const shownUrl = (row: Pick<IntegrationRow, 'url' | 'migrated_table'>): string | null =>
  row.url && row.migrated_table === 'git_providers' ? maskUrlSecrets(row.url) : row.url;

/** Where a token's scopes are granted, in words (the provider's token settings). */
function scopeWhere(row: { provider: string; url: string | null }): string {
  const host = row.url ? maskUrlSecrets(row.url).replace(/\/+$/, '') : null;
  switch (row.provider) {
    case 'gitea':
    case 'forgejo':
      return `${host ?? 'the server'}/user/settings/applications (the token's owner)`;
    case 'github':
      return 'github.com › Settings › Developer settings › Personal access tokens (or the GitHub App permissions)';
    case 'gitlab':
      return `${host ?? 'gitlab.com'}/-/user_settings/personal_access_tokens`;
    case 'bitbucket':
      return 'bitbucket.org › Personal settings › API tokens';
    case 'ntfy':
      return `${host ?? 'the ntfy server'} (ntfy access control: ntfy access <user> <topic> write)`;
    default:
      return `the ${row.provider} side${host ? ` (${host})` : ''}`;
  }
}

/** The next health after one check (§17.44.3): one failure degraded, two in a row (or a revoked credential) failing. */
export function nextHealth(prev: IntegrationHealth, outcome: IntegrationHealthOutcome, at: string): IntegrationHealth {
  if (outcome.unchecked) {
    return {
      state: 'unknown',
      error: null,
      checked_at: at,
      since: prev.state === 'unknown' ? prev.since : at,
      failures: 0,
    };
  }
  if (outcome.ok) {
    return { state: 'ok', error: null, checked_at: at, since: prev.state === 'ok' ? prev.since : at, failures: 0 };
  }
  const failures = prev.failures + 1;
  const state = outcome.revoked || failures >= 2 ? 'failing' : 'degraded';
  return {
    state,
    error: outcome.error ?? 'check failed',
    checked_at: at,
    since: prev.state === state ? prev.since : at,
    failures,
  };
}

/** The outcome of a test or check that could not tell (VM-2703). */
const NOT_CHECKED: IntegrationHealthOutcome = { ok: false, unchecked: true };

/** What a health result comes from: a periodic check, the owner's Test (nothing missing), a notification send. */
export type HealthSource = 'check' | 'test' | 'delivery';

/**
 * Health after a check, a test or a notification send (VM-2188). A send stamps `delivery`; a check keeps it. While the last
 * send failed, a passing check proves only that the service answers, not that it takes the notifications (an ntfy
 * token that may not publish): the state stays until a send arrives or a full Test passes. The Test settles the failed send
 * for good (VM-2295): later checks count as usual again. A state that is `ok` now was settled before `settled_at` existed.
 */
export function healthAfter(
  prev: IntegrationHealth,
  outcome: IntegrationHealthOutcome,
  at: string,
  via: HealthSource,
): IntegrationHealth {
  if (via === 'delivery') {
    return {
      ...nextHealth(prev, outcome, at),
      delivery: { at, ok: outcome.ok, error: outcome.ok ? null : (outcome.error ?? 'send failed') },
    };
  }
  let delivery = prev.delivery ?? null;
  if (delivery && !delivery.ok && !delivery.settled_at) {
    if (prev.state === 'ok' || (via === 'test' && outcome.ok)) delivery = { ...delivery, settled_at: at };
    else if (outcome.ok) return { ...prev, checked_at: at };
  }
  return { ...nextHealth(prev, outcome, at), ...(delivery ? { delivery } : {}) };
}

/** Run modes that get an integration's MCP server when the toggle names none (§17.44.6). */
export const DEFAULT_MCP_MODES: readonly RunMode[] = ['dev', 'test', 'controller', 'chat'];

/** What a toggle write needs to know besides the input (VM-1205). */
export interface McpToggleContext {
  /** The provider's adapter can mint per-run tokens (the `container` form). */
  canMint: boolean;
  /** Why this integration cannot mint although its provider can (missing setup, VM-1208); null = it can. */
  mintProblem?: string | null;
  actor: string;
  at: string;
}

/** The toggle context of a write: can the provider mint, and does this row have what its minter needs (VM-1208). */
function mintContext(
  adapter: IntegrationAdapter | undefined,
  settings: Readonly<Record<string, unknown>>,
  extra: readonly string[],
  actor: string,
  method?: string,
): McpToggleContext {
  const minter = adapter?.runTokens;
  return {
    canMint: !!minter,
    mintProblem: minter?.unavailable?.({ settings, extra, ...(method ? { method } : {}) }) ?? null,
    actor,
    at: new Date().toISOString(),
  };
}

/**
 * The stored "MCP for agents" toggle from a write (VM-821): enabling needs a server — a remote http one, a stdio one
 * for a node sidecar (VM-1058) or a command inside the run container with per-run tokens (VM-1205), defaults filled in
 * — except on a legacy row whose toggle maps a catalog entry (the built-in gitea server). The container form needs a
 * provider that mints tokens, and switching it on needs the owner's confirmation (`confirm_token_in_runs`), kept as
 * `token_in_runs` while the form stays.
 */
export function mcpToggle(
  input: IntegrationMcpInput,
  current: IntegrationRow['mcp'],
  ctx: McpToggleContext = { canMint: false, actor: 'owner', at: new Date().toISOString() },
): IntegrationRow['mcp'] {
  const given = input.server === undefined ? (current.server ?? null) : input.server;
  const parsed = given ? IntegrationMcpServer.safeParse(given) : null;
  if (parsed && !parsed.success) {
    throw HttpError.badRequest(`mcp.server: ${parsed.error.issues.map((i) => i.message).join('; ')}`, {
      field: 'mcp.server',
    });
  }
  const server = parsed?.data ? mcpServerDefaults(parsed.data) : null;
  if (input.enabled && !server && typeof current.catalog !== 'string') {
    throw HttpError.badRequest('MCP for agents needs mcp.server (a remote MCP endpoint or a stdio command)', {
      field: 'mcp.server',
    });
  }
  const container = server?.transport === 'container';
  if (container && !ctx.canMint) {
    throw HttpError.badRequest('this provider cannot mint per-run tokens: use a remote or a stdio server', {
      field: 'mcp.server.transport',
      reason: 'run_tokens_unsupported',
    });
  }
  if (container && ctx.mintProblem) {
    throw HttpError.badRequest(ctx.mintProblem, { field: 'mcp.server.transport', reason: 'run_tokens_unsupported' });
  }
  const wasContainer = (current.server as { transport?: unknown } | null | undefined)?.transport === 'container';
  const kept = container && wasContainer ? (current.token_in_runs ?? null) : null;
  const confirmed =
    container && input.confirm_token_in_runs === true ? { confirmed_by: ctx.actor, confirmed_at: ctx.at } : kept;
  if (container && input.enabled && !confirmed) {
    throw HttpError.badRequest(
      'a token enters runs with this form: confirm it (confirm_token_in_runs) to switch it on',
      { field: 'mcp.confirm_token_in_runs', reason: 'confirmation_required' },
    );
  }
  const { token_in_runs: _old, ...rest } = current;
  return {
    ...rest,
    ...(confirmed ? { token_in_runs: confirmed } : {}),
    enabled: input.enabled,
    server: server ?? null,
    modes: mcpSessionModes(input.modes ?? (current.modes as RunMode[] | undefined) ?? DEFAULT_MCP_MODES),
    tool_allowlist: [...(input.tool_allowlist ?? (current.tool_allowlist as string[] | undefined) ?? [])],
    write_tools: input.write_tools ?? (current.write_tools as boolean | undefined) ?? false,
    trusted_answers: input.trusted_answers ?? (current.trusted_answers as boolean | undefined) ?? false,
  };
}

/** A server with its defaults filled in; a stdio server's plain env must not hold a secret (VM-1058). */
function mcpServerDefaults(server: IntegrationMcpServer): IntegrationMcpServer {
  if (server.transport === 'http') {
    return {
      ...server,
      auth_header: server.auth_header ?? 'Authorization',
      auth_prefix: server.auth_prefix ?? 'Bearer ',
    };
  }
  if (server.transport === 'stdio') {
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (looksSecret(key, value)) {
        throw HttpError.badRequest(
          `mcp.server.env.${key} looks like a secret: put the credential in the integration's auth (credential_env)`,
          { field: `mcp.server.env.${key}`, reason: 'secret_literal' },
        );
      }
    }
  }
  if (server.transport === 'container') {
    for (const [key, value] of Object.entries(server.env ?? {})) {
      if (looksSecret(key, value)) {
        throw HttpError.badRequest(
          `mcp.server.env.${key} looks like a secret: the run gets its own token in token_env`,
          { field: `mcp.server.env.${key}`, reason: 'secret_literal' },
        );
      }
    }
    return {
      transport: 'container',
      command: server.command,
      args: [...(server.args ?? [])],
      env: { ...server.env },
      token_env: server.token_env ?? 'MCP_TOKEN',
      ttl_minutes: server.ttl_minutes ?? MCP_RUN_TOKEN_DEFAULT_TTL_MINUTES,
    };
  }
  return {
    transport: 'stdio',
    command: server.command,
    args: [...(server.args ?? [])],
    env: { ...server.env },
    credential_env: server.credential_env ?? 'MCP_TOKEN',
    memory_mb: server.memory_mb ?? MCP_SIDECAR_DEFAULT_MEMORY_MB,
    node: server.node ?? null,
  };
}

/**
 * `run_modes` of a write (VM-903): only ai integrations have them; the session modes in `SESSION_MODES` order with
 * `research`/`design` stored as `dev` (VM-1904: those tasks run as dev runs), null for none (= the provider's default).
 * undefined = not given.
 */
export function checkRunModes(
  kinds: readonly IntegrationKind[],
  input: readonly RunMode[] | null | undefined,
): SessionMode[] | null | undefined {
  if (input === undefined) return undefined;
  if (input !== null && input.length > 0 && !kinds.includes('ai')) {
    throw HttpError.badRequest('run_modes applies to ai integrations only', {
      field: 'run_modes',
      reason: 'wrong_kind',
    });
  }
  if (!input?.length) return null;
  return mcpSessionModes(input);
}

/** Legacy tables whose records report their own secret uses (`InlineSecrets` sources); their mirrors do not. */
const MIRRORED_TABLES = new Set(['git_providers', 'accounts', 'config']);
/**
 * The dialog's provider settings (VM-1176): the listed fields, then the text properties of the adapter's settings
 * schema that the list misses (labelled by their key, required when the schema requires them). Settings with their own
 * controls (`events`, `poll_seconds`) and deprecated aliases (`.meta({ deprecated: true })`) are left out.
 */
export function settingsFields(
  listed: readonly IntegrationSettingFieldDef[],
  schema: ZodType | undefined,
): NonNullable<IntegrationProviderInfo['settings_fields']> {
  const out = listed.map((f) => ({
    key: f.key,
    label: f.label,
    help: f.help ?? null,
    placeholder: f.placeholder ?? null,
    required: f.required ?? false,
    ...(f.options ? { options: [...f.options] } : {}),
    ...(f.boolean ? { boolean: true } : {}),
  }));
  if (!schema) return out;
  let json: {
    properties?: Record<string, { type?: unknown; description?: unknown; deprecated?: unknown; enum?: unknown }>;
    required?: unknown;
  };
  try {
    json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as typeof json;
  } catch {
    return out;
  }
  const required = Array.isArray(json.required) ? (json.required as unknown[]) : [];
  for (const [key, prop] of Object.entries(json.properties ?? {})) {
    if (
      (prop.type !== 'string' && prop.type !== 'boolean') ||
      prop.deprecated === true ||
      INTEGRATION_RESERVED_SETTINGS.includes(key) ||
      out.some((f) => f.key === key)
    ) {
      continue;
    }
    const words = key.replace(/_/g, ' ');
    out.push({
      key,
      label: words.charAt(0).toUpperCase() + words.slice(1),
      help: typeof prop.description === 'string' ? prop.description : null,
      placeholder: null,
      required: required.includes(key),
      // An enum is a select, not a free-text field (VM-1340).
      ...(Array.isArray(prop.enum) && prop.enum.length && prop.enum.every((v) => typeof v === 'string')
        ? { options: prop.enum as string[] }
        : {}),
      // A boolean (VM-1692): a checkbox in the dialog.
      ...(prop.type === 'boolean' ? { boolean: true } : {}),
    });
  }
  return out;
}

/** A registry namespace: lower-case path segments (`team`, `org/apps`). */
const isNamespace = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length <= 128 &&
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(v);

export class IntegrationService {
  /** Health checks in flight (one per integration). */
  private readonly checking = new Set<string>();
  /** Writes on legacy-backed integrations go through the legacy records (VM-819); set once the services exist. */
  private legacy: LegacyBridge | undefined;
  /** Webhooks or polling and the rate-limit budget of an integration (the poller, VM-859). */
  private eventsView: ((row: IntegrationRow) => IntegrationEvents | null) | undefined;

  /** Providers of integrations that host repos without a legacy record, per row version and credential (VM-3117). */
  private readonly gitHosts = new Map<string, { key: string; git: GitProvider }>();

  /** External secret refs through `secrets` integrations (HashiCorp Vault, VM-852). */
  readonly externalSecrets: ExternalSecrets;

  constructor(private readonly deps: IntegrationServiceDeps) {
    this.externalSecrets = new ExternalSecrets({
      integration: (name) => integrationByName(this.deps.repos, name),
      backend: (row) => {
        const full = this.repo.get(row.id);
        const facet = full ? this.adapter(full.provider)?.facets?.secrets : undefined;
        if (!full || !facet) return undefined;
        // A backend's own credential is a local vault secret (written so; checked again against loops).
        if ([full.auth.secret, ...Object.values(full.auth.extra)].some((r) => r && parseExternalSecretRef(r))) {
          throw new HttpError(503, 'unavailable', `integration ${full.name} takes its credential from another backend`);
        }
        return facet(this.config(full));
      },
      reportHealth: (row, outcome) => {
        const current = this.repo.get(row.id);
        if (!current?.enabled) return;
        this.applyHealth(current, outcome.error ? { ...outcome, error: this.scrub(outcome.error, []) } : outcome);
      },
      cacheSeconds: () => deps.secretCacheSeconds?.() ?? 60,
      ...(deps.registerSecret ? { register: deps.registerSecret } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.log ? { log: deps.log } : {}),
    });
  }

  private get repo() {
    return this.deps.repos.integrations;
  }

  private nowIso(): string {
    return new Date((this.deps.now ?? Date.now)()).toISOString();
  }

  private atomic<T>(fn: () => T): T {
    return this.deps.events ? this.deps.events.atomic(fn) : fn();
  }

  setLegacyBridge(bridge: LegacyBridge): void {
    this.legacy = bridge;
  }

  setEventsView(view: (row: IntegrationRow) => IntegrationEvents | null): void {
    this.eventsView = view;
  }

  adapter(provider: string): IntegrationAdapter | undefined {
    return this.deps.registry.get('adapter', provider);
  }

  /** Kinds a provider can serve: its adapter's, else the spec table; undefined = unknown provider. */
  private providerKinds(provider: string): readonly IntegrationKind[] | undefined {
    return this.adapter(provider)?.kinds ?? INTEGRATION_PROVIDER_KINDS[provider];
  }

  /** Providers the add flow offers (task VM-1037): the spec table plus registered adapters, sorted by name. */
  providers(): IntegrationProviderInfo[] {
    const names = [...new Set([...Object.keys(INTEGRATION_PROVIDER_KINDS), ...this.deps.registry.names('adapter')])];
    return names.sort().map((provider) => {
      const adapter = this.adapter(provider);
      return {
        provider,
        kinds: [...(this.providerKinds(provider) ?? [])],
        adapter: adapter !== undefined,
        auth_methods: [...(adapter?.authMethods ?? [])],
        needs_url: adapter ? (adapter.needsUrl ?? false) : null,
        settings_fields: settingsFields(
          adapter?.settingsFields ?? INTEGRATION_SETTING_FIELDS[provider] ?? [],
          adapter?.settingsSchema,
        ),
        extra_secret_fields: (INTEGRATION_EXTRA_SECRET_FIELDS[provider] ?? []).map((f) => ({
          key: f.key,
          label: f.label,
          help: f.help ?? null,
          multiline: f.multiline ?? false,
        })),
        presets: (adapter?.presets ?? []).map((p) => ({
          id: p.id,
          label: p.label,
          url: p.url ?? null,
          settings: { ...(p.settings ?? {}) },
        })),
      };
    });
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /**
   * The row addressed by `ref`: an id, a name (any case) or a former name (newest `integration.renamed` from it).
   */
  private find(ref: string): IntegrationRow | undefined {
    if (ULID.test(ref)) {
      const byId = this.repo.get(ref);
      if (byId) return byId;
    }
    return integrationByName(this.deps.repos, ref);
  }

  /**
   * What a pipeline step target needs of an integration (VM-850): provider, url, the vault names of its credentials
   * (`secret`, `extra` by purpose), enabled.
   * Undefined when the integration does not exist or is not allowed for the project.
   */
  forStep(
    ref: string,
    projectId: string | null,
  ):
    | {
        provider: string;
        url: string | null;
        secret: string | null;
        extra: Record<string, string>;
        settings: Record<string, unknown>;
        enabled: boolean;
      }
    | undefined {
    const row = this.find(ref);
    if (!row || (projectId === null ? row.allowed_projects.length > 0 : !this.visible(row, { projectId })))
      return undefined;
    return {
      provider: row.provider,
      url: row.url,
      secret: row.auth.secret ?? null,
      extra: { ...row.auth.extra },
      settings: { ...row.settings },
      enabled: row.enabled,
    };
  }

  /**
   * The `repos.host` name of an integration for a project's repo (VM-3117), its credential read. 404 when the project
   * may not use it, 400 when it is off or hosts no repos.
   */
  async gitHost(ref: string, projectId: string): Promise<string> {
    const row = this.row(ref, { projectId });
    const name = gitHostName(row);
    const refuse = (why: string) => HttpError.badRequest(`integration ${row.name} ${why}`, { field: 'host' });
    if (!name || !row.kinds.includes('git')) throw refuse('is not a git integration that hosts repos');
    if (!row.enabled) throw refuse('is disabled');
    await this.prepare(row);
    return name;
  }

  /** A git integration without a legacy record by the exact name repos and projects call it, disabled ones too. */
  private ownHost(name: string): IntegrationRow | undefined {
    const row = this.repo.byName(name);
    return row && !row.migrated_table && row.name === name && gitHostName(row) ? row : undefined;
  }

  /** What {@link GitProviderService} needs of them (VM-3178); `setDefault` comes from the app, it writes the config. */
  gitIntegrations(setDefault: (name: string | null) => void): GitIntegrationHosts {
    const view = (row: IntegrationRow): GitIntegrationHost => ({
      id: row.id,
      name: row.name,
      version: row.version,
      provider: row.provider,
      url: row.url,
      owner: typeof row.settings.owner === 'string' ? row.settings.owner : null,
      enabled: row.enabled,
      limited: row.allowed_projects.length > 0,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
    return {
      git: (name) => this.integrationGit(name),
      get: (name) => {
        const row = this.ownHost(name);
        return row && view(row);
      },
      list: () =>
        this.repo
          .list()
          .filter((r) => this.ownHost(r.name) && this.adapter(r.provider)?.facets?.git)
          .map(view),
      resolve: (ref) => {
        const row = this.find(ref);
        return (row && gitHostName(row)) ?? undefined;
      },
      default: () => {
        const name = this.layerRoles(this.globalLayer()).repo_host?.[0];
        const row = name === undefined ? undefined : this.find(name);
        return row && this.ownHost(row.name) ? row.name : undefined;
      },
      setDefault,
    };
  }

  /** The provider of a git integration without a legacy record, by its `repos.host` name; undefined = none, or off. */
  integrationGit(name: string): GitProvider | undefined {
    const row = this.ownHost(name);
    if (!row?.enabled) return undefined;
    const facet = this.adapter(row.provider)?.facets?.git;
    if (!facet) return undefined;
    const cfg = this.adapterConfig(row);
    const key = JSON.stringify([row.version, cfg.auth]);
    const cached = this.gitHosts.get(row.id);
    if (cached?.key === key) return cached.git;
    const git = facet(cfg);
    this.gitHosts.set(row.id, { key, git });
    return git;
  }

  private row(ref: string, viewer?: IntegrationViewer): IntegrationRow {
    const row = this.find(ref);
    if (!row || !this.visible(row, viewer)) throw HttpError.notFound(`integration ${ref} not found`);
    return row;
  }

  private visible(row: IntegrationRow, viewer?: IntegrationViewer): boolean {
    const p = viewer?.projectId;
    return !p || row.allowed_projects.length === 0 || row.allowed_projects.includes(p);
  }

  entry(row: IntegrationRow): Integration {
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      provider: row.provider,
      kinds: row.kinds,
      url: shownUrl(row),
      auth: row.auth,
      settings: row.settings,
      capabilities: { items: row.capabilities, detected_at: row.detected_at },
      last_test: row.last_test ?? null,
      allowed_projects: row.allowed_projects,
      enabled: row.enabled,
      mcp: row.mcp,
      run_modes: row.run_modes?.length ? mcpSessionModes(row.run_modes) : null,
      allowed_modes: row.kinds.includes('ai') ? aiRunModes(row.provider, row.run_modes) : null,
      health: row.health,
      ...(this.eventsView ? { events: this.eventsView(row) } : {}),
      source: row.source,
      migrated_from:
        row.migrated_table && row.migrated_key ? { table: row.migrated_table, key: row.migrated_key } : null,
      adapter: this.adapter(row.provider) !== undefined,
      run_tokens: this.runTokensView(row),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** Can this row mint per-run tokens (VM-1210): null = its provider cannot; else why it cannot yet (null = it can). */
  private runTokensView(row: IntegrationRow): Integration['run_tokens'] {
    const minter = this.adapter(row.provider)?.runTokens;
    if (!minter) return null;
    return {
      problem:
        minter.unavailable?.({
          settings: row.settings,
          extra: Object.keys(row.auth.extra),
          method: row.auth.method,
        }) ?? null,
    };
  }

  list(viewer?: IntegrationViewer): Integration[] {
    const users = this.pipelineUsers(viewer);
    return this.repo
      .list()
      .filter((r) => this.visible(r, viewer))
      .map((r) => ({ ...this.entry(r), used_by: users.get(r.id) ?? [] }));
  }

  get(ref: string, viewer?: IntegrationViewer): Integration {
    const row = this.row(ref, viewer);
    return { ...this.entry(row), used_by: this.pipelineUsers(viewer).get(row.id) ?? [] };
  }

  /** The pipelines that name each integration, by any of its names (VM-2562); a project sees its own and global ones. */
  private pipelineUsers(viewer?: IntegrationViewer): Map<string, SecretUse[]> {
    const out = new Map<string, SecretUse[]>();
    for (const p of this.deps.repos.pipelines?.list() ?? []) {
      if (viewer?.projectId && p.project_id && p.project_id !== viewer.projectId) continue;
      const where = p.project_id ? (this.deps.repos.projects.get(p.project_id)?.slug ?? p.project_id) : 'global';
      const ids = new Set(pipelineIntegrationNames(p).map((n) => this.find(n)?.id));
      for (const id of ids) {
        if (!id) continue;
        out.set(id, [...(out.get(id) ?? []), { kind: 'pipeline', id: p.id, label: `pipeline ${p.name} (${where})` }]);
      }
    }
    return out;
  }

  /**
   * Whether a run of `mode` may use `provider` (VM-903): true when no enabled ai integration of the provider exists
   * (nothing restricts it), else when one of them serves the mode (`run_modes` or the provider's default).
   */
  providerServesMode(provider: string, mode: RunMode): boolean {
    const rows = this.repo.list().filter((r) => r.enabled && r.provider === provider && r.kinds.includes('ai'));
    return rows.length === 0 || rows.some((r) => aiServesMode(r.provider, r.run_modes, mode));
  }

  /**
   * Config paths that point a mode at a provider whose ai integrations do not serve it (VM-903, SPEC §17.44):
   * `task_types.design.variants` and `model_policy.rules` (`set.provider` for `when.modes`, every scheduled mode when
   * absent). A mode's own provider is its account's (VM-1906): accounts serve only the modes their integration allows.
   */
  modeProviderProblems(config: Config): { path: string; message: string }[] {
    const out: { path: string; message: string }[] = [];
    const seen = new Set<string>();
    const check = (path: string, provider: string, mode: RunMode) => {
      if (this.providerServesMode(provider, mode) || seen.has(`${path}\0${provider}\0${mode}`)) return;
      seen.add(`${path}\0${provider}\0${mode}`);
      out.push({
        path,
        message:
          `${path}: no enabled ${provider} integration serves ${mode} runs (its run_modes); ` +
          `add ${mode} with vibem integration set <name> --run-modes … or pick another provider`,
      });
    };
    for (const v of config.task_types.design.variants) check('task_types.design.variants', v.provider, 'dev');
    for (const rule of config.model_policy.rules) {
      const provider = rule.set.provider;
      if (!provider) continue;
      for (const mode of rule.when.modes ?? WORK_MODES) check('model_policy.rules', provider, mode);
    }
    return out;
  }

  /** Every stored row (the MCP proxy's generated entries, VM-821). */
  rows(): IntegrationRow[] {
    return this.repo.list();
  }

  /** The stored row by id or name for the ops and the MCP proxy (VM-821); 404 when unknown or not visible. */
  rowOf(ref: string, viewer?: IntegrationViewer): IntegrationRow {
    return this.row(ref, viewer);
  }

  /** The adapter config with credentials resolved, for one master-side call (VM-821); never leaves the master. */
  adapterConfig(row: IntegrationRow): IntegrationConfig {
    return this.config(row);
  }

  /**
   * Reads the row's external secret refs (VM-852) so {@link adapterConfig} finds them fresh; throws the backend's
   * clear error (503 when it is down). A no-op for rows with vault secrets only.
   */
  async prepare(row: Pick<IntegrationRow, 'auth'>): Promise<void> {
    for (const ref of externalRefsOf(row.auth)) await this.externalSecrets.resolve(ref);
  }

  /** Every external secret ref an enabled integration names (VM-852), for the periodic refresh. */
  *externalRefs(): Generator<string> {
    for (const r of this.repo.list()) if (r.enabled) yield* externalRefsOf(r.auth);
  }

  /** Removes the config's credential values and known secrets from text an adapter or server answered (VM-821). */
  scrubFor(text: string, cfg: IntegrationConfig | undefined, max = TEXT_MAX): string {
    return this.scrub(text, this.secretsOf(cfg), max);
  }

  /**
   * {@link scrubFor} for a JSON answer (VM-2449): every text in it on its own, so the answer keeps its structure. A
   * text is read together with its key, as some secrets are only known by their name.
   */
  scrubAnswer(answer: unknown, cfg: IntegrationConfig | undefined): unknown {
    const scrub = (s: string) => this.scrubFor(s, cfg, Number.MAX_SAFE_INTEGER);
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return scrub(v);
      if (typeof v === 'number') {
        // A number that is a secret as a whole; one that only contains some digits of it stays a number.
        const text = scrub(String(v));
        return /\d/.test(text) ? v : text;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v === null || typeof v !== 'object') return v;
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => {
          if (typeof x !== 'string') return [scrub(k), walk(x)];
          const own = scrub(x);
          const named = scrub(`${k}: ${own}`);
          return [scrub(k), named.startsWith(`${k}: `) ? named.slice(k.length + 2) : own];
        }),
      );
    };
    return walk(answer);
  }

  /** Enabled integrations a project may use (runs and roles, VM-818/821). */
  forProject(projectId: string, kind?: IntegrationKind): Integration[] {
    return this.list({ projectId }).filter((i) => i.enabled && (!kind || i.kinds.includes(kind)));
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  private checkFreeName(name: string, self?: string): void {
    const taken = this.repo.byName(name);
    if (taken && taken.id !== self) {
      throw HttpError.conflict(`integration ${taken.name} already exists (names ignore case)`, {
        reason: 'exists',
        field: 'name',
      });
    }
  }

  private checkKinds(provider: string, kinds: readonly IntegrationKind[] | undefined): IntegrationKind[] {
    const supported = this.providerKinds(provider);
    if (!supported) {
      const known = [...new Set([...Object.keys(INTEGRATION_PROVIDER_KINDS), ...this.deps.registry.names('adapter')])];
      throw HttpError.badRequest(`unknown provider ${provider} (known: ${known.sort().join(', ')})`, {
        field: 'provider',
      });
    }
    if (!kinds) return [...supported];
    const wrong = kinds.filter((k) => !supported.includes(k));
    if (wrong.length) {
      throw HttpError.badRequest(
        `provider ${provider} cannot serve ${wrong.join(', ')} (it serves ${supported.join(', ')})`,
        { reason: 'wrong_kind', field: 'kinds' },
      );
    }
    return [...new Set(kinds)];
  }

  /** Project ids or slugs → ids (404 for an unknown one). */
  private projectIds(refs: readonly string[]): string[] {
    const out: string[] = [];
    for (const ref of refs) {
      const p = this.deps.repos.projects.resolve(ref);
      if (!p) throw HttpError.badRequest(`project ${ref} not found`, { field: 'allowed_projects' });
      if (!out.includes(p.id)) out.push(p.id);
    }
    return out;
  }

  /** Adapter schema + no secret-looking literals anywhere in `settings` (§17.44.1). */
  private checkSettings(provider: string, settings: Record<string, unknown>): Record<string, unknown> {
    const problems: string[] = [];
    const walk = (value: unknown, path: string, key: string) => {
      if (typeof value === 'string') {
        if (looksSecret(key, value)) {
          problems.push(`settings.${path} looks like a secret: store it in the vault and reference it from auth`);
        }
      } else if (Array.isArray(value)) {
        value.forEach((v, i) => walk(v, `${path}[${i}]`, key));
      } else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, k);
      }
    };
    walk(settings, '', '');
    if ((POLLED_PROVIDERS as readonly string[]).includes(provider)) problems.push(...eventSettingProblems(settings));
    if (settings[CLONE_FROM_URL] !== undefined && typeof settings[CLONE_FROM_URL] !== 'boolean')
      problems.push(`settings.${CLONE_FROM_URL} is true or false`);
    if (problems.length) throw HttpError.badRequest(problems.join('; '), { problems });
    const schema = this.adapter(provider)?.settingsSchema;
    if (!schema) return settings;
    const parsed = schema.safeParse(settings);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `settings.${i.path.join('.')}: ${i.message}`);
      throw HttpError.badRequest(issues.join('; '), { problems: issues });
    }
    return parsed.data as Record<string, unknown>;
  }

  /** A secret field input → the vault name to store (a pasted value becomes `INTEGRATION_<NAME>_<FIELD>`). */
  private secretName(
    input: SecretRefInput,
    owner: { id: string; name: string; field: string; current: string | null; actor: string; provider: string },
  ): string {
    const named = secretInputName(input as Parameters<typeof secretInputName>[0]);
    if (named !== undefined && parseExternalSecretRef(named)) return this.checkExternalRef(named, owner);
    const inline = this.deps.inline;
    if (!inline) {
      const named = secretInputName(input);
      if (named === undefined) throw new HttpError(503, 'unavailable', 'no secret vault on this master');
      return named;
    }
    return inline.resolve(input as Parameters<typeof inline.resolve>[0], {
      kind: 'integration',
      id: owner.id,
      suggest: secretNameFrom(`INTEGRATION_${owner.name}_${owner.field}`),
      current: owner.current,
      actor: owner.actor,
    });
  }

  /**
   * An external ref written into a credential (VM-852): its integration must exist and be a `secrets` integration
   * other than this one, and a secrets backend's own credential must stay a local vault secret (no chains or loops).
   */
  private checkExternalRef(ref: string, owner: { id: string; field: string; provider: string }): string {
    const field = owner.field === 'TOKEN' ? 'auth.secret' : `auth.extra.${owner.field}`;
    if (this.providerKinds(owner.provider)?.includes('secrets')) {
      throw HttpError.badRequest(`a secrets integration takes its credential from the local vault, not ${ref}`, {
        field,
        reason: 'external_ref_not_allowed',
      });
    }
    const target = integrationByName(this.deps.repos, parseExternalSecretRef(ref)!.integration);
    if (!target) {
      throw HttpError.badRequest(`${ref}: no integration named ${parseExternalSecretRef(ref)!.integration}`, {
        field,
        reason: 'unknown_reference',
      });
    }
    if (target.id === owner.id || !target.kinds.includes('secrets')) {
      throw HttpError.badRequest(`${ref}: ${target.name} is not a secrets integration`, {
        field,
        reason: 'wrong_kind',
      });
    }
    return ref;
  }

  /**
   * A create with an external ref (VM-852) must not reach a legacy record (accounts, git providers keep vault names):
   * answers the body when the bridge would not take it, else 400 before anything is written.
   */
  private noLegacyExternal(body: IntegrationCreate): IntegrationCreate {
    if (this.legacy && LEGACY_CREATE_PROVIDERS.has(body.provider)) {
      throw HttpError.badRequest(
        `${body.provider} integrations keep their credential in a legacy record: external secret refs are not supported there yet`,
        {
          field: 'auth.secret',
          reason: 'external_ref_not_allowed',
        },
      );
    }
    return body;
  }

  private auth(
    input: IntegrationAuthInput | undefined,
    current: IntegrationAuth | null,
    owner: { id: string; name: string; actor: string; provider: string },
  ): IntegrationAuth {
    if (!input) return current ?? { method: 'none', secret: null, username: null, extra: {} };
    if (input.method === 'none' && (input.secret || Object.keys(input.extra ?? {}).length)) {
      throw HttpError.badRequest('auth method none takes no secret', { field: 'auth.secret' });
    }
    const secret =
      input.secret === undefined
        ? (current?.secret ?? null)
        : input.secret === null
          ? null
          : this.secretName(input.secret, { ...owner, field: 'TOKEN', current: current?.secret ?? null });
    if (input.method !== 'none' && input.method !== 'device_login' && !secret) {
      throw HttpError.badRequest(`auth method ${input.method} needs a secret`, { field: 'auth.secret' });
    }
    const extra: Record<string, string> = input.extra === undefined ? { ...(current?.extra ?? {}) } : {};
    for (const [key, value] of Object.entries(input.extra ?? {})) {
      extra[key] = this.secretName(value, { ...owner, field: key, current: current?.extra[key] ?? null });
    }
    const username = input.username === undefined ? (current?.username ?? null) : input.username;
    return { method: input.method, secret, username, extra };
  }

  private publish(type: string, row: IntegrationRow, actor: string, summary: string, data: object = {}): void {
    this.deps.events?.publish({
      type,
      actor,
      summary,
      data: {
        id: row.id,
        name: row.name,
        provider: row.provider,
        kinds: row.kinds,
        url: shownUrl(row),
        enabled: row.enabled,
        version: row.version,
        ...data,
      },
    });
  }

  create(body: IntegrationCreate, actor: string): Integration {
    this.checkFreeName(body.name);
    const kinds = this.checkKinds(body.provider, body.kinds);
    const adapter = this.adapter(body.provider);
    const url = body.url ? body.url.replace(/\/+$/, '') : null;
    if (adapter?.needsUrl && !url)
      throw HttpError.badRequest(`provider ${body.provider} needs a url`, { field: 'url' });
    if (adapter && body.auth && !adapter.authMethods.includes(body.auth.method)) {
      throw HttpError.badRequest(
        `provider ${body.provider} takes auth ${adapter.authMethods.join(', ')}, not ${body.auth.method}`,
        { field: 'auth.method' },
      );
    }
    const settings = this.checkSettings(body.provider, body.settings ?? {});
    const allowed = this.projectIds(body.allowed_projects ?? []);
    const runModes = checkRunModes(kinds, body.run_modes);
    // A legacy-backed provider (an account, a git provider) is created as its legacy record and mirrored (VM-819).
    const legacyId = this.legacy?.create(externalRefsOf(body.auth).length ? this.noLegacyExternal(body) : body, actor);
    if (legacyId) {
      const mirrored = this.repo.get(legacyId);
      if (mirrored) {
        if (body.kinds && kinds.some((k) => !mirrored.kinds.includes(k))) this.repo.update(legacyId, { kinds });
        if (runModes !== undefined) this.repo.update(legacyId, { run_modes: runModes });
        // A git provider record has no allowed projects: they stay on the row, which the mirror keeps (VM-1358).
        if (mirrored.migrated_table === 'git_providers' && allowed.length) {
          this.repo.update(legacyId, { allowed_projects: allowed });
        }
        // Settings the legacy record has no column for (the Changes mode, a poll interval) stay on the row (VM-1176).
        if (Object.keys(settings).some((k) => !(k in mirrored.settings))) {
          this.repo.update(legacyId, { settings: { ...mirrored.settings, ...settings } });
        }
        // Auth the git provider record has no column for (VM-1159/VM-1210): GitHub App auth, extra secrets.
        const recordAuth = this.recordlessAuth(mirrored, body.auth, actor);
        if (recordAuth) this.repo.update(legacyId, { auth: recordAuth });
        const row = this.repo.get(legacyId)!;
        this.publish('integration.created', row, actor, `integration ${row.name} added (${row.provider})`);
        return this.entry(row);
      }
    }
    const id = newId();
    // The pasted secrets and the row commit together (a refused insert leaves no stray vault secret).
    const row = this.atomic(() => {
      const created = this.repo.create({
        id,
        name: body.name,
        provider: body.provider,
        kinds,
        url,
        auth: this.auth(body.auth, null, { id, name: body.name, actor, provider: body.provider }),
        settings,
        capabilities: [],
        allowed_projects: allowed,
        enabled: body.enabled ?? true,
        mcp: body.mcp
          ? mcpToggle(
              body.mcp,
              { enabled: false },
              mintContext(adapter, settings ?? {}, Object.keys(body.auth?.extra ?? {}), actor, body.auth?.method),
            )
          : { enabled: false },
        run_modes: runModes ?? null,
        health: UNKNOWN_HEALTH,
        source: 'owner',
        migrated_table: null,
        migrated_key: null,
      });
      this.publish('integration.created', created, actor, `integration ${created.name} added (${created.provider})`);
      return created;
    });
    // Its name may be a former one of another backend (VM-2322): values read through that one are not its own.
    if (row.kinds.includes('secrets')) this.externalSecrets.forget(row.name);
    return this.entry(row);
  }

  /**
   * {@link patch}, and the remotes of the repos it hosts follow when their clone URLs change with it (VM-3182): both
   * in one transaction, so no repo is left with an address its provider does not know. A server that does not answer
   * refuses the change (503).
   */
  async change(
    ref: string,
    body: IntegrationPatch,
    ifMatch: number[] | undefined,
    actor: string,
  ): Promise<Integration> {
    const row = this.row(ref);
    const source = this.cloneSources(row, body);
    if (!source) return this.patch(ref, body, ifMatch, actor);
    checkVersion(row, ifMatch);
    const git = this.adapter(row.provider)!.facets!.git!(this.adapterConfig(row));
    let moves: RemoteMove[];
    try {
      moves = await remoteMoves(this.hostedRepos(row), git, source.from, source.to);
    } catch (err) {
      throw new HttpError(
        503,
        'unavailable',
        `the repos of ${row.name} could not be looked up, nothing was changed: ${this.scrub(String((err as Error).message), [])}`,
      );
    }
    return this.atomic(() => {
      if (this.repo.get(row.id)?.version !== row.version) {
        throw HttpError.conflict(`integration ${row.name} was changed meanwhile: try again`);
      }
      const changed = this.patch(ref, body, undefined, actor);
      for (const move of moves) this.moveRemote(move, actor);
      return changed;
    });
  }

  /** The clone addresses before and after a patch that changes them; null when it does not. */
  private cloneSources(row: IntegrationRow, body: IntegrationPatch): { from: CloneSource; to: CloneSource } | null {
    if (row.source === 'env' || row.source === 'builtin' || !this.adapter(row.provider)?.facets?.git) return null;
    if (!INTEGRATION_SETTING_FIELDS[row.provider]?.some((f) => f.key === CLONE_FROM_URL)) return null;
    const url = (u: string | null) => u || 'https://gitlab.com'; // only GitLab goes without one
    const from = { own: clonesFromUrl(row), url: url(row.url) };
    const to = {
      own: body.settings ? clonesFromUrl({ settings: body.settings }) : from.own,
      url: url(body.url === undefined ? row.url : body.url),
    };
    return cloneSourceChanged(from, to) ? { from, to } : null;
  }

  /** The repos a git integration hosts for their projects, with its credential; archived projects' too. */
  private hostedRepos(row: IntegrationRow): Repo[] {
    const { repos, projects } = this.deps.repos;
    const name = gitHostName(row);
    if (!name || !repos) return [];
    return repos
      .listAll()
      .filter((r) => r.provider_access && (r.host ?? projects.get(r.project_id)?.git_provider) === name);
  }

  private moveRemote({ id, from, to }: RemoteMove, actor: string): void {
    const { repos, projects } = this.deps.repos;
    if (repos?.get(id)?.remote !== from) return;
    const repo = repos.update(id, { remote: to });
    if (!repo) return;
    this.deps.events?.publish({
      type: 'repo.updated',
      project_id: repo.project_id,
      actor,
      summary: `repo ${repo.name} of ${projects.get(repo.project_id)?.name ?? repo.project_id}: clone URL is ${to} now`,
      data: { repo, fields: ['remote'] } as unknown as JsonObject,
    });
  }

  patch(ref: string, body: IntegrationPatch, ifMatch: number[] | undefined, actor: string): Integration {
    const row = this.row(ref);
    if (row.source === 'builtin' && row.provider === 'vibemachine') return this.patchBuiltin(row, body, ifMatch, actor);
    if (row.source === 'builtin' || row.source === 'env') {
      throw HttpError.conflict(
        `integration ${row.name} is ${row.source === 'env' ? "configured by the master's environment" : 'built in'} and cannot be changed here`,
        { reason: row.source },
      );
    }
    checkVersion(row, ifMatch);
    const rename = body.name !== undefined && body.name !== row.name ? body.name : undefined;
    if (rename) this.checkFreeName(rename, row.id);
    const kinds = body.kinds !== undefined ? this.checkKinds(row.provider, body.kinds) : undefined;
    const settings = body.settings !== undefined ? this.checkSettings(row.provider, body.settings) : undefined;
    const allowed = body.allowed_projects !== undefined ? this.projectIds(body.allowed_projects) : undefined;
    const url = body.url === undefined ? undefined : body.url ? body.url.replace(/\/+$/, '') : null;
    const adapter = this.adapter(row.provider);
    if (adapter?.needsUrl && url === null) throw HttpError.badRequest(`provider ${row.provider} needs a url`);
    if (adapter && body.auth && !adapter.authMethods.includes(body.auth.method)) {
      throw HttpError.badRequest(`provider ${row.provider} takes auth ${adapter.authMethods.join(', ')}`, {
        field: 'auth.method',
      });
    }
    this.checkNarrowing(row, kinds, allowed);
    const mcp =
      body.mcp !== undefined
        ? mcpToggle(
            body.mcp,
            row.mcp,
            mintContext(
              adapter,
              settings ?? row.settings,
              Object.keys(body.auth?.extra === undefined ? row.auth.extra : body.auth.extra),
              actor,
              body.auth?.method ?? row.auth.method,
            ),
          )
        : undefined;
    const runModes = checkRunModes(kinds ?? row.kinds, body.run_modes);
    if (this.legacy?.handles(row)) {
      if (externalRefsOf(body.auth).length) {
        throw HttpError.badRequest(
          `integration ${row.name} keeps its credential in its ${row.migrated_table ?? 'legacy'} record: external secret refs are not supported there yet`,
          { field: 'auth.secret', reason: 'external_ref_not_allowed' },
        );
      }
      return this.patchLegacy(row, body, actor, kinds, settings, mcp, runModes, allowed);
    }
    const credentialChanged = body.auth !== undefined;
    const updated = this.atomic(() => {
      const auth =
        body.auth !== undefined
          ? this.auth(body.auth, row.auth, { id: row.id, name: rename ?? row.name, actor, provider: row.provider })
          : undefined;
      const next = this.repo.update(row.id, {
        ...(rename ? { name: rename } : {}),
        ...(kinds ? { kinds } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(auth ? { auth } : {}),
        ...(settings ? { settings } : {}),
        ...(allowed ? { allowed_projects: allowed } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(mcp ? { mcp } : {}),
        ...(runModes !== undefined ? { run_modes: runModes } : {}),
      })!;
      if (rename) {
        this.publish('integration.renamed', next, actor, `integration renamed ${row.name} → ${rename}`, {
          from: row.name,
        });
        // The roles that name it follow in every config layer (VM-2454).
        const { config, projects, pipelines } = this.deps.repos;
        if (config) renameInConfig({ config, projects }, swapRoleNames(row.name, rename));
        // So do the pipeline steps that name it (VM-2953).
        if (pipelines) renameStepIntegration({ pipelines }, row.name, rename);
        // And the repos and projects it hosts (VM-3117, VM-3178); a mirrored one's follow its git provider.
        if (!row.migrated_table && gitHostName(row)) {
          this.deps.repos.repos?.renameHost(row.name, rename);
          projects.renameGitProvider(row.name, rename);
        }
        // The external refs that name it follow, like the references of a renamed vault secret (VM-2322).
        if (next.kinds.includes('secrets')) this.deps.inline?.renameIntegration(row.name, rename);
      }
      const changed = Object.keys(body).filter((k) => k !== 'name');
      if (changed.length) {
        this.publish('integration.updated', next, actor, `integration ${next.name} changed (${changed.join(', ')})`, {
          changed,
        });
      }
      return next;
    });
    if (body.enabled === false) this.health().resolve(integrationHealthKey(row.id), 'integration disabled');
    if (rename) this.deps.onNameChange?.(updated, row.name, rename);
    // A secrets backend whose address or credential changed answers anew (VM-852).
    if (updated.kinds.includes('secrets')) {
      this.externalSecrets.forget(row.name);
      if (rename) this.externalSecrets.forget(rename);
    }
    // Rotation (§17.44.4): a new credential is re-tested at once; a pass resolves a failing item.
    if (credentialChanged && updated.enabled && this.adapter(updated.provider)) {
      void this.test(updated.id, actor).catch((err) =>
        this.deps.log?.('integration re-test failed', { id: updated.id, err: this.scrub(String(err), []) }),
      );
    }
    return this.entry(updated);
  }

  /**
   * The built-in row (Settings v2, VM-1695): only its registry's address nodes reach it by (`url`) and the namespace
   * (`settings.namespace`) change; everything else is built in.
   */
  private patchBuiltin(row: IntegrationRow, body: IntegrationPatch, ifMatch: number[] | undefined, actor: string) {
    const other = Object.entries(body).filter(([k, v]) => v !== undefined && k !== 'url' && k !== 'settings');
    if (other.length) {
      throw HttpError.conflict(
        `integration ${row.name} is built in: only its registry address (url) and namespace (settings.namespace) change`,
        { reason: 'builtin', fields: other.map(([k]) => k) },
      );
    }
    checkVersion(row, ifMatch);
    const namespace = body.settings?.namespace;
    if (body.settings !== undefined) {
      const keys = Object.keys(body.settings).filter(
        (k) => body.settings![k] !== undefined && body.settings![k] !== null,
      );
      if (
        keys.some((k) => k !== 'namespace') ||
        (namespace !== undefined && namespace !== null && !isNamespace(namespace))
      ) {
        throw HttpError.badRequest(
          'the built-in registry takes settings.namespace only (a lower-case registry namespace)',
          {
            field: 'settings',
          },
        );
      }
    }
    let url: string | null | undefined;
    if (body.url !== undefined) {
      url = body.url ? body.url.replace(/\/+$/, '') : null;
      if (url && !/^https?:\/\/[^/\s]+$/.test(url)) {
        throw HttpError.badRequest('the built-in registry address is https://<host>[:<port>]', { field: 'url' });
      }
    }
    const next = this.repo.update(row.id, {
      ...(url !== undefined ? { url } : {}),
      ...(body.settings !== undefined
        ? { settings: typeof namespace === 'string' && namespace ? { namespace } : {} }
        : {}),
    })!;
    const changed = Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined);
    if (changed.length) {
      this.publish('integration.updated', next, actor, `integration ${next.name} changed (${changed.join(', ')})`, {
        changed,
      });
    }
    return this.entry(next);
  }

  /**
   * A patch of a legacy-backed row (VM-819): the legacy part (name, url, credential, owner, allowed projects, enabled)
   * goes to the legacy record and comes back through the mirror; kinds, the settings (a git provider's replaced,
   * VM-1176) and a git provider's allowed projects (VM-1358) stay on the row.
   */
  private patchLegacy(
    row: IntegrationRow,
    body: IntegrationPatch,
    actor: string,
    kinds: IntegrationKind[] | undefined,
    settings: Record<string, unknown> | undefined,
    mcp: IntegrationRow['mcp'] | undefined,
    runModes: SessionMode[] | null | undefined,
    allowed: string[] | undefined,
  ): Integration {
    this.legacy!.patch(row, body, actor);
    const mirrored = this.repo.get(row.id) ?? row;
    const recordAuth = this.recordlessAuth(mirrored, body.auth, actor);
    const rest = {
      ...(recordAuth ? { auth: recordAuth } : {}),
      ...(kinds ? { kinds } : {}),
      // Settings are replaced like on any row (VM-1176): a key left out is removed, so a cleared owner goes too. Account rows keep what their record derives (`account_kind`) under the patch.
      ...(settings
        ? {
            settings:
              row.migrated_table === 'accounts' && mirrored.settings.account_kind !== undefined
                ? { account_kind: mirrored.settings.account_kind, ...settings }
                : settings,
          }
        : {}),
      ...(body.enabled !== undefined && row.migrated_table !== 'accounts' ? { enabled: body.enabled } : {}),
      ...(mcp ? { mcp: { ...mirrored.mcp, ...mcp } } : {}),
      ...(runModes !== undefined ? { run_modes: runModes } : {}),
      // Accounts keep allowed projects in their record; a git provider's live on the row (VM-1358).
      ...(allowed && row.migrated_table === 'git_providers' ? { allowed_projects: allowed } : {}),
    };
    const next = Object.keys(rest).length ? this.repo.update(row.id, rest)! : mirrored;
    if (next.name !== row.name) {
      this.publish('integration.renamed', next, actor, `integration renamed ${row.name} → ${next.name}`, {
        from: row.name,
      });
    }
    const changed = Object.keys(body).filter((k) => k !== 'name');
    if (changed.length) {
      this.publish('integration.updated', next, actor, `integration ${next.name} changed (${changed.join(', ')})`, {
        changed,
      });
    }
    if (body.enabled === false) this.health().resolve(integrationHealthKey(row.id), 'integration disabled');
    return this.entry(next);
  }

  /**
   * The parts of a written auth a git provider record cannot hold (VM-1159/VM-1210): auth method `app` (a GitHub App;
   * the record keeps its key as the token secret) and the extra secrets. They live on the mirrored row, which the
   * mirror keeps (`legacy.ts`). Undefined = nothing of that kind written, or not a git provider row.
   */
  private recordlessAuth(
    row: IntegrationRow,
    input: IntegrationAuthInput | null | undefined,
    actor: string,
  ): IntegrationAuth | undefined {
    if (!input || row.migrated_table !== 'git_providers') return undefined;
    // The registry login of a Gitea's Packages (VM-1695) is the row's own too: the record has no username.
    const username = input.username !== undefined && input.username !== row.auth.username;
    if (input.method !== 'app' && row.auth.method !== 'app' && input.extra === undefined && !username) return undefined;
    return this.auth(
      {
        method: input.method,
        ...(input.extra !== undefined ? { extra: input.extra } : {}),
        ...(username ? { username: input.username ?? null } : {}),
      },
      row.auth,
      {
        id: row.id,
        name: row.name,
        actor,
        provider: row.provider,
      },
    );
  }

  delete(
    ref: string,
    actor: string,
    { ifMatch, ...opts }: { deleteSecret?: boolean; ifMatch?: number[] | undefined } = {},
  ): UnusedSecrets & { ok: true } {
    const row = checkVersion(this.row(ref), ifMatch);
    if (row.source === 'builtin' || row.source === 'env') {
      throw HttpError.conflict(
        `integration ${row.name} is ${row.source === 'env' ? 'env-seeded' : 'built in'} and cannot be removed`,
        {
          reason: row.source,
        },
      );
    }
    const users = this.roleUsers(row);
    if (users.length) {
      throw HttpError.conflict(
        `integration ${row.name} is used by ${users.map(userText).join(', ')}: change those roles first`,
        { reason: 'in_use', users },
      );
    }
    this.checkHosting(row, () => true);
    if (this.legacy?.handles(row)) {
      const out = this.legacy.delete(row, actor, opts);
      this.publish('integration.deleted', row, actor, `integration ${row.name} removed`);
      this.health().resolve(integrationHealthKey(row.id), 'integration removed');
      return out;
    }
    const refs = [row.auth.secret, ...Object.values(row.auth.extra)];
    const result = this.atomic(() => {
      this.repo.delete(row.id);
      this.publish('integration.deleted', row, actor, `integration ${row.name} removed`);
      const unused = this.deps.inline?.unused(refs) ?? [];
      const deleted = opts.deleteSecret && unused.length ? this.deps.inline!.deleteUnused(unused, actor) : [];
      return { unused_secrets: unused.filter((n) => !deleted.includes(n)), deleted_secrets: deleted };
    });
    this.health().resolve(integrationHealthKey(row.id), 'integration removed');
    this.deps.onNameChange?.(row, row.name, null);
    return { ok: true, ...result };
  }

  // ── project roles (SPEC §17.44.5, task VM-818) ──────────────────────────────

  /** The global config layer. */
  private globalLayer(): JsonObject {
    return (this.deps.repos.config?.get()?.data ?? {}) as JsonObject;
  }

  /** A layer's role values: role → names (a scalar role gives one name or none); undefined = not set there. */
  private layerRoles(layer: JsonObject | null | undefined): Partial<Record<IntegrationRole, string[]>> {
    const roles = ((layer?.integrations as JsonObject | undefined)?.roles ?? {}) as Record<string, unknown>;
    const out: Partial<Record<IntegrationRole, string[]>> = {};
    for (const role of INTEGRATION_ROLE_NAMES) {
      const v = roles[role];
      if (v === undefined) continue;
      out[role] = v === null ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
    }
    return out;
  }

  /** Why `name` cannot fill `role` (for `projectId`, or as the global default); null when it can. */
  private roleProblem(
    name: string,
    role: IntegrationRole,
    projectId: string | null,
  ): {
    reason: 'unknown_reference' | 'not_allowed' | 'wrong_kind' | 'incomplete';
    message: string;
    row?: IntegrationRow;
  } | null {
    const row = this.find(name);
    const kind = INTEGRATION_ROLES[role].kind;
    if (!row) return { reason: 'unknown_reference', message: `unknown integration ${name}` };
    if (!row.kinds.includes(kind)) {
      return {
        reason: 'wrong_kind',
        message: `${row.name} is not a ${kind} integration (${row.kinds.join(', ')})`,
        row,
      };
    }
    if (!row.enabled) return { reason: 'not_allowed', message: `${row.name} is disabled`, row };
    if (projectId && row.allowed_projects.length > 0 && !row.allowed_projects.includes(projectId)) {
      const slug = this.deps.repos.projects.get(projectId)?.slug ?? projectId;
      return { reason: 'not_allowed', message: `${row.name} is not allowed for project ${slug}`, row };
    }
    // The global repo host is where new projects get their repos (VM-3101); a project's own role only names who answers.
    if (role === 'repo_host' && !projectId && !row.migrated_table) {
      if (!this.adapter(row.provider)?.facets?.git) {
        return {
          reason: 'not_allowed',
          message: `${row.name} (${row.provider}) cannot host the repos of new projects`,
          row,
        };
      }
      // A new project is none of those it is limited to (VM-3178).
      if (row.allowed_projects.length > 0) {
        return {
          reason: 'not_allowed',
          message: `${row.name} is limited to some projects, so new projects cannot be hosted there`,
          row,
        };
      }
    }
    // Refused here rather than at the first image (VM-2393).
    const problem = role === 'registry' ? registryRowProblem(row) : null;
    return problem ? { reason: 'incomplete', message: `${row.name} ${problem}`, row } : null;
  }

  /**
   * Checks role values a config patch adds (names already in the layer before are let through, like other references):
   * 400 `unknown_reference`, `wrong_kind`, `incomplete` (a registry without an address, namespace or login) or
   * `not_allowed` (disabled, not allowed for the project, or a global repo host new projects cannot use, VM-3101). The global layer
   * is the default of every project, so only a project layer checks allowed projects.
   */
  checkRoles(before: JsonObject | null | undefined, next: JsonObject, projectId?: string): void {
    const had = this.layerRoles(before);
    const problems: { path: string; reason: string; message: string }[] = [];
    for (const [role, names] of Object.entries(this.layerRoles(next)) as [IntegrationRole, string[]][]) {
      for (const name of names) {
        if (had[role]?.includes(name)) continue;
        const p = this.roleProblem(name, role, projectId ?? null);
        if (p) problems.push({ path: `integrations.roles.${role}`, reason: p.reason, message: p.message });
      }
    }
    if (problems.length) {
      throw new HttpError(400, 'validation_failed', problems.map((p) => `${p.path}: ${p.message}`).join('; '), {
        reason: problems[0]!.reason,
        problems,
      });
    }
  }

  /** The roles of a project: value and layer per role, the integrations it resolves to, warnings. */
  roles(projectId: string): ProjectIntegrations {
    const project = this.deps.repos.projects.get(projectId);
    if (!project) throw HttpError.notFound(`project ${projectId} not found`);
    const own = this.layerRoles(project.config_overrides as JsonObject);
    const global = this.layerRoles(this.globalLayer());
    const roles: ProjectIntegrationRole[] = INTEGRATION_ROLE_NAMES.map((role) => {
      const { kind, multiple } = INTEGRATION_ROLES[role];
      const source = own[role] !== undefined ? 'project' : global[role] !== undefined ? 'global' : 'default';
      const names = own[role] ?? global[role] ?? [];
      const effective: ProjectIntegrationRole['effective'] = [];
      const warnings: string[] = [];
      for (const name of names) {
        const p = this.roleProblem(name, role, project.id);
        if (p) {
          warnings.push(
            `${p.message}: left out${p.message.endsWith('disabled') ? ' (the role falls back as if unset)' : ''}`,
          );
          continue;
        }
        const row = this.find(name)!;
        if (!effective.some((e) => e.id === row.id))
          effective.push({ id: row.id, name: row.name, provider: row.provider });
      }
      const value = multiple ? names : (names[0] ?? null);
      return { role, kind, multiple, value, source, effective, warnings };
    });
    const tracker = this.trackerRow(roles)?.row;
    return {
      project_id: project.id,
      roles,
      issue_tracker: tracker ? { id: tracker.id, name: tracker.name, provider: tracker.provider } : null,
    };
  }

  /** The first enabled integration with a tracker facet the `issue_sources` role names. */
  private trackerRow(roles: readonly ProjectIntegrationRole[]) {
    for (const e of roles.find((r) => r.role === 'issue_sources')?.effective ?? []) {
      const row = this.repo.get(e.id);
      const facet = row?.enabled ? this.adapter(row.provider)?.facets?.tracker : undefined;
      if (row && facet) return { row, facet };
    }
    return undefined;
  }

  /** Does a tracker replace the repo host as the project's issue source? Asks no credential (task VM-2319). */
  hasTracker(projectId: string): boolean {
    return !!this.roles(projectId).issue_tracker;
  }

  /**
   * The same for a project that does not exist yet, by its config layer (the dry run of an import, VM-2873). An
   * integration limited to some projects is none of a new one's.
   */
  hasTrackerWith(layer: JsonObject): boolean {
    const names = this.layerRoles(layer).issue_sources ?? this.layerRoles(this.globalLayer()).issue_sources ?? [];
    return names.some((name) => {
      if (this.roleProblem(name, 'issue_sources', null)) return false;
      const row = this.find(name)!;
      return row.allowed_projects.length === 0 && !!this.adapter(row.provider)?.facets?.tracker;
    });
  }

  /**
   * The project's issue tracker (task VM-846): the first enabled integration with a tracker facet its `issue_sources`
   * role names, with its credentials resolved (external refs read first); null = none (issues come from the repo host).
   */
  async trackerFor(projectId: string): Promise<TrackerSource | null> {
    const found = this.trackerRow(this.roles(projectId).roles);
    if (!found) return null;
    await this.prepare(found.row);
    return found.facet(this.config(found.row));
  }

  /** Config layers whose roles name this integration (any of its names resolves to it). */
  roleUsers(row: Pick<IntegrationRow, 'id'>): { project: string | null; role: IntegrationRole }[] {
    const out: { project: string | null; role: IntegrationRole }[] = [];
    const scan = (layer: JsonObject | null | undefined, project: string | null) => {
      for (const [role, names] of Object.entries(this.layerRoles(layer)) as [IntegrationRole, string[]][]) {
        if (names.some((n) => this.find(n)?.id === row.id)) out.push({ project, role });
      }
    };
    scan(this.globalLayer(), null);
    for (const p of this.deps.repos.projects.list()) scan(p.config_overrides as JsonObject, p.slug);
    return out;
  }

  /** 409 while the integration hosts repos of projects that would lose it (VM-3117). */
  private checkHosting(row: IntegrationRow, loses: (projectId: string) => boolean): void {
    const host = gitHostName(row);
    // A mirrored one's projects are its git provider's to check; this one's are on no other record (VM-3178).
    const on =
      host && !row.migrated_table ? this.deps.repos.projects.onGitProvider(host).filter((p) => loses(p.id)) : [];
    if (on.length) {
      const names = on.map((p) => p.slug);
      throw HttpError.conflict(
        `integration ${row.name} hosts the project${on.length === 1 ? '' : 's'} ${names.join(', ')}: move ${on.length === 1 ? 'it' : 'them'} to another git integration first`,
        { reason: 'in_use', projects: names },
      );
    }
    const hosted = host ? (this.deps.repos.repos?.onHost(host) ?? []).filter((r) => loses(r.project_id)) : [];
    if (!hosted.length) return;
    const names = hosted.map((r) => `${this.deps.repos.projects.get(r.project_id)?.slug ?? r.project_id}/${r.name}`);
    throw HttpError.conflict(
      `integration ${row.name} hosts ${names.join(', ')}: remove those repos from their projects first`,
      { reason: 'in_use', repos: names },
    );
  }

  /** Narrowing kinds or allowed projects under a role that uses it → 409 with the users (§17.44.5). */
  private checkNarrowing(
    row: IntegrationRow,
    kinds: IntegrationKind[] | undefined,
    allowed: string[] | undefined,
  ): void {
    if (kinds && !kinds.includes('git')) this.checkHosting(row, () => true);
    if (allowed?.length) this.checkHosting(row, (id) => !allowed.includes(id));
    const users: { project: string | null; role: IntegrationRole }[] = [];
    // New projects are none of the allowed ones: the default host stays open to all (VM-3178).
    if (allowed?.length && !row.migrated_table) {
      for (const u of this.roleUsers(row)) if (u.project === null && u.role === 'repo_host') users.push(u);
    }
    if (kinds) {
      for (const u of this.roleUsers(row)) if (!kinds.includes(INTEGRATION_ROLES[u.role].kind)) users.push(u);
    }
    if (allowed && allowed.length > 0) {
      for (const p of this.deps.repos.projects.list()) {
        if (allowed.includes(p.id)) continue;
        const own = this.layerRoles(p.config_overrides as JsonObject);
        for (const role of INTEGRATION_ROLE_NAMES) {
          if (own[role] === undefined) continue; // the global default falls back per project; only own choices count
          if (own[role]!.some((n) => this.find(n)?.id === row.id)) users.push({ project: p.slug, role });
        }
      }
    }
    if (users.length) {
      throw HttpError.conflict(
        `integration ${row.name} is used by ${users.map(userText).join(', ')}: change those roles first`,
        { reason: 'in_use', users },
      );
    }
  }

  // ── secrets (inline secret users, task VM-65) ──────────────────────────────

  /**
   * Every secret reference of every integration, for the vault's `used_by` (and so which auto-created secrets are
   * unused). A row mirroring a legacy record (VM-819: a git provider, an account, a notification or registry setting)
   * is not a user of its own: the legacy record reports the secret (`git provider x`, `setting Telegram bot token`),
   * and a mirror whose record was just removed must not keep that record's secret alive (VM-1091).
   */
  *secretRefs(): Generator<{ secret: string; kind: string; id: string; label: string }> {
    for (const r of this.repo.list()) {
      if (r.migrated_table && MIRRORED_TABLES.has(r.migrated_table)) continue;
      for (const secret of [r.auth.secret, ...Object.values(r.auth.extra)]) {
        // External refs (VM-852) are not vault secrets: nothing to keep alive there.
        if (secret && !parseExternalSecretRef(secret)) {
          yield { secret, kind: 'integration', id: r.id, label: `integration ${r.name}` };
        }
      }
    }
  }

  /** The external refs in stored credentials, also of disabled integrations (they follow a rename, VM-2322). */
  *storedExternalRefs(): Generator<string> {
    for (const r of this.repo.list()) yield* externalRefsOf(r.auth);
  }

  /** A vault secret was renamed: references follow (inside the rename's transaction). */
  renameSecret(from: string, to: string): void {
    for (const r of this.repo.list()) {
      const extra = Object.fromEntries(Object.entries(r.auth.extra).map(([k, v]) => [k, v === from ? to : v]));
      if (r.auth.secret !== from && !Object.values(r.auth.extra).includes(from)) continue;
      this.repo.update(r.id, { auth: { ...r.auth, secret: r.auth.secret === from ? to : r.auth.secret, extra } });
    }
  }

  // ── test and health ────────────────────────────────────────────────────────

  private reveal(name: string): string {
    // An external ref (VM-852): read beforehand by prepare(); a stale one answers the backend's error (503).
    if (parseExternalSecretRef(name)) return this.externalSecrets.peek(name);
    const vault = this.deps.vault;
    if (!vault?.get(name)) throw new Error(`vault secret ${name} not found`);
    return vault.reveal(name);
  }

  /** The adapter's config with credentials resolved (in memory only). */
  private config(row: Pick<IntegrationRow, 'id' | 'name' | 'provider' | 'kinds' | 'url' | 'settings' | 'auth'>) {
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(row.auth.extra)) extra[k] = this.reveal(v);
    const cfg: IntegrationConfig = {
      id: row.id,
      name: row.name,
      provider: row.provider,
      kinds: row.kinds,
      url: row.url,
      settings: row.settings,
      auth: {
        method: row.auth.method,
        username: row.auth.username,
        secret: row.auth.secret ? this.reveal(row.auth.secret) : null,
        extra,
      },
    };
    return cfg;
  }

  /** Removes credential values (and anything the redactor knows) from adapter text. */
  private scrub(text: string, values: readonly (string | null)[], max = TEXT_MAX): string {
    const own = values.filter((v): v is string => !!v);
    const out = this.deps.redact ? this.deps.redact(text, own, MASK) : text;
    return maskValues(out, own, { mask: MASK }).slice(0, max);
  }

  private secretsOf(cfg: IntegrationConfig | undefined): (string | null)[] {
    return cfg ? [cfg.auth.secret, ...Object.values(cfg.auth.extra)] : [];
  }

  private result(
    outcome: IntegrationTestOutcome,
    cfg: IntegrationConfig | undefined,
    at: string,
  ): IntegrationTestResult {
    const values = this.secretsOf(cfg);
    const clean = (s: string | null | undefined) => (s == null ? null : this.scrub(s, values));
    const capabilities: IntegrationCapability[] = outcome.capabilities.map((c) => ({
      name: c.name,
      ok: c.ok,
      missing_scopes: c.missing_scopes.map((s) => this.scrub(s, values)),
      detail: clean(c.detail),
    }));
    return {
      ok: outcome.ok,
      reachable: outcome.reachable,
      ...(outcome.not_tested ? { not_tested: true } : {}),
      version: clean(outcome.version),
      identity: clean(outcome.identity),
      capabilities,
      missing_scopes: [...new Set(capabilities.flatMap((c) => c.missing_scopes))],
      error: clean(outcome.error),
      tested_at: at,
      ...(outcome.warnings?.length ? { warnings: outcome.warnings.map((w) => this.scrub(w, values)) } : {}),
      ...(outcome.permissions ? { permissions: outcome.permissions.map((p) => ({ ...p })) } : {}),
      ...(outcome.app_events ? { app_events: outcome.app_events.map((e) => ({ ...e })) } : {}),
      ...(outcome.permissions_note ? { permissions_note: clean(outcome.permissions_note) } : {}),
    };
  }

  private async runTest(
    row: Pick<IntegrationRow, 'id' | 'name' | 'provider' | 'kinds' | 'url' | 'settings' | 'auth'>,
    resolve: () => IntegrationConfig,
    externalRefs: readonly string[] = externalRefsOf(row.auth),
  ): Promise<IntegrationTestResult> {
    const at = this.nowIso();
    const adapter = this.adapter(row.provider);
    if (!adapter) {
      return this.result(
        {
          ok: false,
          reachable: false,
          not_tested: true,
          capabilities: [],
          error: `not tested: VibeMachine has no connection test for provider ${row.provider} yet`,
        },
        undefined,
        at,
      );
    }
    let cfg: IntegrationConfig | undefined;
    try {
      for (const ref of externalRefs) await this.externalSecrets.resolve(ref);
      cfg = resolve();
    } catch (err) {
      return this.result(
        { ok: false, reachable: false, capabilities: [], error: err instanceof Error ? err.message : String(err) },
        undefined,
        at,
      );
    }
    let outcome: IntegrationTestOutcome;
    try {
      outcome = await adapter.test(cfg);
    } catch (err) {
      outcome = {
        ok: false,
        reachable: false,
        capabilities: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return this.result(outcome, cfg, at);
  }

  /** Test connection (§17.44.3): stores capabilities and `last_test`, publishes `integration.tested`. */
  async test(ref: string, actor: string): Promise<IntegrationTestResult> {
    const row = this.row(ref);
    const result = await this.runTest(row, () => this.config(row));
    const current = this.repo.get(row.id);
    if (!current) return result; // removed meanwhile
    const patch: Parameters<typeof this.repo.noteCheck>[1] = { last_test: result };
    if (result.ok) {
      patch.capabilities = result.capabilities;
      patch.detected_at = result.tested_at;
    }
    this.atomic(() => {
      const after = this.repo.noteCheck(row.id, patch) ?? current;
      this.publish(
        'integration.tested',
        after,
        actor,
        `integration ${after.name} tested: ${result.ok ? `ok${result.warnings?.length ? `, but ${result.warnings.join('; ')}` : ''}` : result.not_tested ? (result.error ?? 'not tested') : `failed (${result.error ?? 'error'})`}`,
        {
          ok: result.ok,
          ...(result.not_tested ? { not_tested: true } : {}),
          missing_scopes: result.missing_scopes,
          error: result.error,
          ...(result.warnings ? { warnings: result.warnings } : {}),
        },
      );
    });
    // A passing test is a successful check: health recovers (rotation resolves a failing item at once). A failing one
    // is a failed check (VM-1341: a refused API key left the pill at 'not checked'), unless only token scopes are
    // missing: the integration answers, it just cannot do everything.
    if (current.enabled) {
      // A test missing no scopes proved the credential may do everything (an ntfy publish): it clears a failed send
      // too; with scopes missing it is only a check (VM-2188).
      // The row as stored now: its capabilities are this test's (VM-2187 reads the role gaps from them).
      if (result.not_tested) {
        // Neither passed nor failed (VM-2703): whatever an earlier check said no longer stands.
        this.applyHealth(this.repo.get(row.id) ?? current, NOT_CHECKED);
      } else if (result.ok) {
        this.applyHealth(
          this.repo.get(row.id) ?? current,
          { ok: true },
          result.missing_scopes.length ? 'check' : 'test',
        );
      } else if (result.missing_scopes.length === 0) {
        this.applyHealth(this.repo.get(row.id) ?? current, { ok: false, error: result.error ?? 'test failed' });
      }
    }
    return result;
  }

  /** Tests a draft before it is added (`POST /integrations/test`): nothing is stored; pasted values stay in memory. */
  async testDraft(body: IntegrationCreate): Promise<IntegrationTestResult> {
    const kinds = this.checkKinds(body.provider, body.kinds);
    const settings = this.checkSettings(body.provider, body.settings ?? {});
    const valueOf = (input: SecretRefInput) => {
      const named = secretInputName(input as Parameters<typeof secretInputName>[0]);
      return named !== undefined ? this.reveal(named) : (input as { value: string }).value;
    };
    const draft = {
      id: '00000000000000000000000000',
      name: body.name,
      provider: body.provider,
      kinds,
      url: body.url ? body.url.replace(/\/+$/, '') : null,
      settings,
      auth: { method: body.auth?.method ?? 'none', secret: null, username: body.auth?.username ?? null, extra: {} },
    } satisfies Parameters<typeof this.config>[0];
    return this.runTest(
      draft,
      () => ({
        ...draft,
        auth: {
          method: draft.auth.method,
          username: draft.auth.username,
          secret: body.auth?.secret ? valueOf(body.auth.secret) : null,
          extra: Object.fromEntries(Object.entries(body.auth?.extra ?? {}).map(([k, v]) => [k, valueOf(v)])),
        },
      }),
      externalRefsOf(body.auth),
    );
  }

  private health(): HealthItems {
    return new HealthItems({
      repos: this.deps.repos,
      events: this.deps.events,
      ...(this.deps.now ? { now: this.deps.now } : {}),
    });
  }

  /** Projects an integration serves, for the health item. */
  private affected(row: IntegrationRow): string {
    if (row.allowed_projects.length === 0) return 'every project';
    return row.allowed_projects.map((id) => this.deps.repos.projects.get(id)?.slug ?? id).join(', ');
  }

  /** Applies one check result: stores health, publishes `integration.health` on a change, raises/resolves the item. */
  private applyHealth(
    row: IntegrationRow,
    outcome: IntegrationHealthOutcome,
    via: HealthSource = 'check',
  ): IntegrationHealth {
    const prev = row.health;
    const at = this.nowIso();
    // A credential that answers but lacks a scope its role needs (VM-2187: a git token that cannot push, an ntfy token
    // that may not publish) is degraded, not ok: the failure would otherwise show only at the first push or send.
    const gaps = row.enabled && row.migrated_table !== 'accounts' ? roleScopeGaps(row.kinds, row.capabilities) : [];
    const base = healthAfter(prev, outcome, at, via);
    const next: IntegrationHealth =
      base.state === 'ok' && gaps.length
        ? {
            ...base,
            state: 'degraded',
            error: scopeGapText(gaps),
            since: prev.state === 'degraded' ? prev.since : at,
          }
        : base;
    this.atomic(() => {
      const after = this.repo.noteCheck(row.id, { health: next }) ?? row;
      if (next.state !== prev.state) {
        this.publish(
          'integration.health',
          after,
          'system',
          `integration ${row.name} is ${next.state}${next.error ? `: ${next.error}` : ''}`,
          { state: next.state, from: prev.state, error: next.error },
        );
      }
    });
    const key = integrationHealthKey(row.id);
    // An account (VM-824) raises its own re-login item: no second item for the integration that mirrors it.
    if (row.migrated_table === 'accounts') return next;
    this.noteScopeGaps(row, gaps);
    if (next.state === 'failing') {
      if (this.deps.outageReported?.(row)) return next;
      this.health().raise({
        key,
        title: `Integration ${row.name} is failing`,
        context: [
          via === 'delivery'
            ? `Notifications sent through the ${row.provider} integration ${row.name}${row.url ? ` (${shownUrl(row)})` : ''} do not arrive: ${next.failures} failed send${next.failures === 1 ? '' : 's'} or check${next.failures === 1 ? '' : 's'} in a row. Events routed only to it reach nobody.`
            : `The ${row.provider} integration ${row.name}${row.url ? ` (${shownUrl(row)})` : ''} failed ${next.failures} health check${next.failures === 1 ? '' : 's'} in a row.`,
          `Error: ${next.error ?? 'unknown'}`,
          `Kinds: ${row.kinds.join(', ')}. Projects: ${this.affected(row)}.`,
          `Check it with \`vibem integration test ${row.name}\`; fix the credential with \`vibem integration set ${row.name} --token -\`.`,
        ].join('\n'),
        urgency: 'normal',
      });
    } else if (next.state === 'unknown') {
      this.health().resolve(key, `integration ${row.name} cannot be checked from here`);
    } else if (base.state === 'ok') {
      // The check passed; a missing scope that makes it degraded has an item of its own (VM-2295).
      this.health().resolve(
        key,
        via === 'delivery'
          ? `a notification through ${row.name} arrived again`
          : `integration ${row.name} answers again`,
      );
    }
    return next;
  }

  /**
   * One inbox item per integration while its credential lacks a scope a role needs (VM-2187), naming the scopes and
   * where to grant them; resolved once a test or check finds them. Scopes no role needs stay on the card only.
   */
  private noteScopeGaps(row: IntegrationRow, gaps: readonly RoleScopeGap[]): void {
    const key = integrationScopeKey(row.id);
    if (!gaps.length) {
      this.health().resolve(key, `integration ${row.name} has the scopes its roles need`);
      return;
    }
    const all = [...new Set(gaps.flatMap((g) => g.missing_scopes))];
    const pull = all.includes(PULL_TOKEN_GAP);
    const scopes = all.filter((s) => s !== PULL_TOKEN_GAP);
    this.health().raise({
      key,
      title:
        pull && !scopes.length
          ? `Integration ${row.name}: nodes will not be able to pull`
          : `Integration ${row.name} lacks ${all.length === 1 ? 'a scope' : 'scopes'}: ${all.join(', ')}`,
      context: [
        `The ${row.provider} integration ${row.name}${row.url ? ` (${shownUrl(row)})` : ''} answers, but its credential cannot do what its role needs:`,
        ...gaps.map(
          (g) =>
            `- ${g.capability} (${g.kind}): missing ${g.missing_scopes.join(', ')}${g.detail ? ` (${g.detail})` : ''}`,
        ),
        `Projects: ${this.affected(row)}.`,
        ...(pull
          ? [
              `Nodes and deploys pull with the read-only pull token, or anonymously without one, and this registry refuses that: add a read-only pull token (Integrations › Edit › Registry pull token) or allow anonymous pulls on the registry; then Test it.`,
            ]
          : []),
        ...(scopes.length
          ? [
              `Grant ${scopes.join(', ')} to the token on ${scopeWhere(row)}, or mint a new one with them and set it with \`vibem integration set ${row.name} --token -\` (Integrations › Edit); then Test it.`,
            ]
          : []),
      ].join('\n'),
      urgency: 'normal',
    });
  }

  /**
   * The result of a notification sent through a channel (VM-2188): `target` is a built-in channel (its integration row,
   * {@link channelRow}) or an added notify integration by name. Stored as the row's last delivery; a failed send counts
   * as a failed health check (degraded, then failing with an inbox item), a later successful one resolves it. Returns
   * null when no enabled notify row answers to `target`. Never throws.
   */
  noteDelivery(target: string, outcome: { ok: boolean; error?: string | null }): IntegrationHealth | null {
    try {
      const rows = this.repo.list();
      const row = (NOTIFY_SETTING_CHANNELS as readonly string[]).includes(target)
        ? channelRow(rows, target as NotifySettingChannel)
        : rows.find((r) => r.name === target && r.enabled && r.kinds.includes('notify'));
      if (!row || !row.enabled) return null;
      let error: string | null = null;
      if (!outcome.ok) {
        let cfg: IntegrationConfig | undefined;
        try {
          cfg = this.config(row);
        } catch {
          cfg = undefined; // a secret that cannot be read: redact only
        }
        error = this.scrub(outcome.error?.trim() || 'the notification was not delivered', this.secretsOf(cfg));
      }
      return this.applyHealth(row, outcome.ok ? { ok: true } : { ok: false, error }, 'delivery');
    } catch {
      return null;
    }
  }

  /** One health check of an integration now (the adapter's cheapest authenticated call). */
  async checkHealth(ref: string): Promise<IntegrationHealth> {
    const row = this.row(ref);
    const adapter = this.adapter(row.provider);
    if (!adapter || !row.enabled) return row.health;
    if (this.checking.has(row.id)) return row.health;
    this.checking.add(row.id);
    try {
      let cfg: IntegrationConfig | undefined;
      let outcome: IntegrationHealthOutcome;
      try {
        await this.prepare(row);
        cfg = this.config(row);
        outcome = await adapter.health(cfg);
      } catch (err) {
        outcome = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (outcome.error) outcome = { ...outcome, error: this.scrub(outcome.error, this.secretsOf(cfg)) };
      const current = this.repo.get(row.id);
      if (!current || !current.enabled) return row.health;
      return this.applyHealth(current, outcome);
    } finally {
      this.checking.delete(row.id);
    }
  }

  /**
   * Rows whose provider has no adapter cannot be checked; before VM-2703 a manual test marked them degraded or failing
   * for good. Their health goes back to `unknown` and the inbox item is resolved.
   */
  private forgetUntestable(): void {
    for (const row of this.repo.list()) {
      if (row.health.state !== 'unknown' && !this.adapter(row.provider)) this.applyHealth(row, NOT_CHECKED);
    }
  }

  /**
   * The periodic pass: every enabled integration with an adapter whose last check is `integrations.health_minutes`
   * old. Roles (VM-818) will narrow this to integrations a role or an allowed project uses.
   */
  async healthTick(): Promise<number> {
    this.forgetUntestable();
    const minutes = this.deps.healthMinutes?.() ?? 15;
    if (minutes <= 0) return 0;
    const now = (this.deps.now ?? Date.now)();
    let checked = 0;
    for (const row of this.repo.list()) {
      if (!row.enabled || !this.adapter(row.provider)) continue;
      const last = row.health.checked_at ? Date.parse(row.health.checked_at) : 0;
      if (now - last < minutes * 60_000) continue;
      await this.checkHealth(row.id);
      checked++;
    }
    return checked;
  }
}

/** The external secret refs (VM-852) among an auth's secret refs, stored or as written. */
export function externalRefsOf(
  auth: { secret?: SecretRefInput | null; extra?: Record<string, SecretRefInput> } | null | undefined,
): string[] {
  if (!auth) return [];
  const out: string[] = [];
  for (const input of [auth.secret, ...Object.values(auth.extra ?? {})]) {
    if (input === null || input === undefined) continue;
    const name = typeof input === 'string' ? input : 'secret' in input ? input.secret : undefined;
    if (name && parseExternalSecretRef(name)) out.push(name);
  }
  return out;
}

const userText = (u: { project: string | null; role: string }) =>
  `${u.project ? `project ${u.project}` : 'the global default'} (${u.role})`;
