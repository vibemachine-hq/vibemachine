/**
 * Integration adapter (SPEC §17.44.3, task VM-817): how the master talks to one provider of the integration model.
 * Registered in the extension registry under kind `adapter`, named by the provider (`gitea`, `ntfy`, …). The core calls
 * `detect`/`test`/`health` with the integration's config and its resolved credentials; results never carry them.
 * Kind facets reuse the existing extension interfaces; they are optional until the provider work of M14–M20 moves the
 * existing implementations behind adapters.
 */
import type { ZodType } from 'zod';
import type {
  IntegrationAppEvent,
  IntegrationAuthMethod,
  IntegrationCapability,
  IntegrationKind,
  IntegrationOpArg,
  IntegrationPermission,
  IntegrationSettingFieldDef,
} from '../schemas/integration.js';
import type { TaskStatus } from '../schemas/task.js';
import type { GitProvider } from './git.js';
import type { NotificationChannel } from './notification.js';
import type { ProviderAdapter } from './provider-adapter.js';
import type { Extension } from './registry.js';

/** What an adapter gets for one call: the stored integration with its credentials resolved (in memory only). */
export interface IntegrationConfig {
  id: string;
  name: string;
  provider: string;
  kinds: readonly IntegrationKind[];
  url: string | null;
  settings: Readonly<Record<string, unknown>>;
  auth: {
    method: IntegrationAuthMethod;
    username: string | null;
    /** The resolved secret value (never stored, logged or returned); null without one. */
    secret: string | null;
    extra: Readonly<Record<string, string>>;
  };
}

export interface IntegrationTestOutcome {
  ok: boolean;
  reachable: boolean;
  /** Nothing was proven either way (VM-2703; the reason is in `error`): not ok, but no failure. */
  not_tested?: boolean;
  version?: string | null;
  identity?: string | null;
  capabilities: readonly IntegrationCapability[];
  error?: string | null;
  /** GitHub App (VM-1420): each permission with its required and granted level and the feature it serves. */
  permissions?: readonly IntegrationPermission[];
  /** GitHub App (VM-1420): the events VibeMachine reacts to and whether the App subscribes to them. */
  app_events?: readonly IntegrationAppEvent[];
  /** A personal token (VM-1420): its classic scopes, or that a fine-grained token's permissions cannot be listed. */
  permissions_note?: string | null;
  /** What will fail although the test passed (VM-3176), each with its fix: the advertised clone host is unreachable. */
  warnings?: readonly string[];
}

export interface IntegrationHealthOutcome {
  ok: boolean;
  error?: string | null;
  /** The provider's answer shows the credential is revoked or expired: `failing` at once (§17.44.3). */
  revoked?: boolean;
  /**
   * Nothing proves the credential yet (VM-2189, an account never checked or used; VM-2703, a deploy target only a node
   * can reach): health is `unknown`, whatever `ok` says.
   */
  unchecked?: boolean;
}

/** A provider preset (Codeberg = forgejo at codeberg.org). */
export interface IntegrationPreset {
  id: string;
  label: string;
  url?: string;
  settings?: Readonly<Record<string, unknown>>;
}

/** One image version as the registry lists it (task VM-834; the master's `ManifestInfo`). */
export interface RegistryManifest {
  digest: string;
  /** Config + layers of a single-arch manifest; for an index the sum of its manifests' sizes as listed. */
  size_bytes: number | null;
  /** The image config's `created` (ISO), for an index its first platform image's; null when unknown. */
  created: string | null;
  /** The digests an index points to (VM-2262: the cleanup keeps them with it); absent for a single image. */
  manifests?: string[];
}

/** What a login is for: who uses it, which repositories (relative to the namespace, `*` globs) and how long. */
export interface RegistryLoginUse {
  /** `project:<slug>`, `join`, `test`, … (the built-in registry names its token after it). */
  sub: string;
  repos: readonly string[];
  /** Pull only (a joining machine, a node image pull): the read-only credential, or none = an anonymous pull. */
  pullOnly?: boolean;
  ttlMs: number;
}

/** A Docker login for a node or run; never stored, logged or returned by the API. */
export interface RegistryLogin {
  username: string | null;
  password: string | null;
}

/**
 * The `registry` facet (SPEC §17.44.3, task VM-834): where an integration's images live, the credentials nodes and runs
 * log in with, and the catalog the master reads and cleans up (OCI distribution API: `_catalog`, tags, manifests,
 * delete by digest). Errors are the master's `CatalogError` (`unauthorized`, `unreachable`, `unsupported`, `failed`),
 * never with a credential in the message.
 */
export interface RegistryFacet {
  /** `host[:port]` images are named by (`<host>/<namespace>/<name>:<tag>`). */
  readonly host: string;
  /** `https://host[:port]` the master reads the catalog from (the built-in registry: its in-process origin). */
  readonly origin: string;
  /** Namespace of the platform's images (a Gitea owner, a Harbor project), null when the integration names none. */
  readonly namespace: string | null;
  /** Credentials for `use`; `{null, null}` = anonymous. Throws when the integration has no usable credential. */
  login(use: RegistryLoginUse): RegistryLogin;
  /** Repository names (`<namespace>/<name>`) starting with `prefix`. */
  repositories(prefix: string): Promise<string[]>;
  tags(name: string): Promise<string[]>;
  /** The tag's manifest, null when it is gone. */
  manifest(name: string, tag: string): Promise<RegistryManifest | null>;
  /** Deletes the manifest `digest` with every tag on it; throws `unsupported` when the registry cannot delete. */
  remove(name: string, digest: string): Promise<void>;
}

/**
 * Why a secret backend could not answer (VM-852): `unavailable` = unreachable, sealed or a 5xx (an outage: health
 * item); `denied` = the credential was refused (revoked, expired, no policy); `not_found` = no such secret or key.
 */
export type SecretBackendFailure = 'unavailable' | 'denied' | 'not_found';

/** A secret backend's error; the message names the backend and the ref, never a value or token. */
export class SecretBackendError extends Error {
  constructor(
    readonly reason: SecretBackendFailure,
    message: string,
  ) {
    super(message);
    this.name = 'SecretBackendError';
  }
}

/** The `secrets` facet (VM-852): reads one key of a secret at `mount`/`path`. */
export interface SecretBackend {
  read(ref: { mount: string; path: string; key: string }): Promise<string>;
}

/** The repo a tracker is asked about. */
export interface TrackerRepo {
  name: string;
  remote: string;
  /** Slug of the repo's project: an integration may serve several projects. */
  project: string;
  /** The owner named the repo (`Repo.name_trusted`): only then may its bare name pick a scope. */
  name_trusted: boolean;
}

export interface TrackerScope {
  /** The scope of the repo's issues; null = this tracker holds none for it. */
  scope: string | null;
  /** The integration's settings name this repo (else the scope is the integration's default). */
  mapped: boolean;
  /** An entry has the repo's name, but the owner did not set that name: no scope until they confirm it. */
  unconfirmed: boolean;
}

/**
 * The `tracker` facet (SPEC §17.13, task VM-846): an issue tracker as the issue source of a project's synced repos
 * (role `issue_sources`). The issue methods are the git provider's (the provider sync reads both alike), keyed by a
 * `scope` instead of a repo: where the tracker keeps the repo's issues (a Jira project key). Issue numbers are unique
 * per scope. Issues carry `taskStatus` (the integration's status mapping); `setTaskStatus` moves an issue the other way.
 */
export interface TrackerSource
  extends
    Required<Pick<GitProvider, 'listIssues' | 'getIssue' | 'listComments' | 'commentIssue'>>,
    Pick<GitProvider, 'issueAuthor'> {
  /** Shown in task sources (`external:<name>`). */
  readonly name: string;
  /** Where the tracker keeps a repo's issues. */
  scope(repo: TrackerRepo): TrackerScope;
  /**
   * Moves the issue to the tracker status mapped from a task status; false when no mapping or no transition leads
   * there (nothing changed). True when it moved or already was there.
   */
  setTaskStatus(scope: string, number: number, status: TaskStatus): Promise<boolean>;
}

/** One facet per kind, reusing the existing interfaces (the deploy facet comes with M19). */
export interface IntegrationFacets {
  git?: (cfg: IntegrationConfig) => GitProvider;
  notify?: (cfg: IntegrationConfig) => NotificationChannel;
  ai?: (cfg: IntegrationConfig) => ProviderAdapter;
  registry?: (cfg: IntegrationConfig) => RegistryFacet;
  secrets?: (cfg: IntegrationConfig) => SecretBackend;
  tracker?: (cfg: IntegrationConfig) => TrackerSource;
}

/** Where an op acts: the master resolves it from the caller's project, never from a raw provider path. */
export interface IntegrationOpTarget {
  /** `target: repo`: the repo's name at the provider (from the project's repo record). */
  repo?: string;
  /** Tracker ops: the scope of the project's repo (`TrackerSource.scope`), never taken from the args. */
  scope?: string;
}

/**
 * An op (SPEC §17.44.6, task VM-821): a named, typed operation an agent runs through the master, executed with the
 * integration's credentials. Args are validated by the master against `args` before `run`; the result is redacted.
 */
export interface IntegrationOpDef {
  name: string;
  kind: IntegrationKind;
  summary: string;
  write: boolean;
  target: 'repo' | 'none';
  args: readonly IntegrationOpArg[];
  /** The result carries text from outside (issue bodies, comments): marked untrusted. Default true. */
  untrusted?: boolean;
  run(
    cfg: IntegrationConfig,
    args: Readonly<Record<string, string | number | boolean>>,
    target: IntegrationOpTarget,
  ): Promise<unknown>;
}

/**
 * A per-run token request (SPEC §17.44.6 "Exception", task VM-1205): a short-lived token for an MCP server that must run
 * inside the run container, scoped to the run's project repos (provider names) and read-only unless `write`.
 */
export interface RunTokenRequest {
  run_id: string;
  /** Provider repo names of the run's project on this integration (may be empty: the adapter's narrowest scope). */
  repos: readonly string[];
  write: boolean;
  /** Wanted lifetime; the adapter may round it (e.g. GitLab expires by day). */
  ttl_s: number;
}

export interface RunToken {
  /** The token itself: goes only into the run's session env. */
  token: string;
  /** What `revoke` needs (provider token id); never the token. */
  ref: string;
  /** When the provider expires it by itself; null = never (the revoke matters). */
  expires_at: string | null;
}

/** Mints and revokes per-run tokens (task VM-1205); providers that cannot mint one have none. */
export interface RunTokenMinter {
  /**
   * Why this integration cannot mint (missing setup on the row: settings, names of its extra secrets); null = it can.
   * Absent = every integration of the provider can (VM-1208: GitHub needs an App besides the personal token).
   */
  unavailable?(setup: {
    settings: Readonly<Record<string, unknown>>;
    extra: readonly string[];
    /** The row's auth method (VM-1159: a GitHub App row keeps the App's key as its secret). */
    method?: string;
  }): string | null;
  mint(cfg: IntegrationConfig, req: RunTokenRequest): Promise<RunToken>;
  /** Revokes `ref`; resolves when it is gone (also when it was gone already). */
  revoke(cfg: IntegrationConfig, ref: string): Promise<void>;
}

export interface IntegrationAdapterCapabilities {
  /** The adapter can test a draft before it is stored (`POST /integrations/test`). */
  dryRun: boolean;
}

export interface IntegrationAdapter extends Extension<IntegrationAdapterCapabilities> {
  /** The provider, e.g. `gitea`; also its registry name. */
  readonly name: string;
  readonly kinds: readonly IntegrationKind[];
  readonly authMethods: readonly IntegrationAuthMethod[];
  readonly presets?: readonly IntegrationPreset[];
  /** Schema of `settings`; absent = any object (still checked for secret-looking literals). */
  readonly settingsSchema?: ZodType;
  /**
   * The settings the add/edit dialog asks for (VM-1176); absent = the provider's `INTEGRATION_SETTING_FIELDS`. Text
   * properties of `settingsSchema` that neither lists are offered too, labelled by their key.
   */
  readonly settingsFields?: readonly IntegrationSettingFieldDef[];
  /** Whether `url` is required (false for Claude subscriptions, web push, …). */
  readonly needsUrl?: boolean;
  /** Capabilities the credential has now (§17.44.3 names), with missing scopes. */
  detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]>;
  /** Full connection test: reachability, version, identity, capabilities. */
  test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome>;
  /** The cheapest authenticated call, for the periodic check. */
  health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome>;
  readonly facets?: IntegrationFacets;
  /** Ops agents may call through the master (§17.44.6); a `git` facet adds the generic git ops on its own. */
  readonly ops?: readonly IntegrationOpDef[];
  /** Per-run tokens for MCP servers inside run containers (§17.44.6 "Exception", VM-1205); absent = cannot mint. */
  readonly runTokens?: RunTokenMinter;
}
