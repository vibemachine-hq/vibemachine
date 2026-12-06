/**
 * Integration adapter (SPEC §17.44.3, task VM-817): how the master talks to one provider of the integration model.
 * Registered in the extension registry under kind `adapter`, named by the provider (`gitea`, `ntfy`, …). The core calls
 * `detect`/`test`/`health` with the integration's config and its resolved credentials; results never carry them.
 * Kind facets reuse the existing extension interfaces; they are optional until the provider work of M14–M20 moves the
 * existing implementations behind adapters.
 */
import type { ZodType } from 'zod';
import type { IntegrationAuthMethod, IntegrationCapability, IntegrationKind } from '../schemas/integration.js';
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
  version?: string | null;
  identity?: string | null;
  capabilities: readonly IntegrationCapability[];
  error?: string | null;
}

export interface IntegrationHealthOutcome {
  ok: boolean;
  error?: string | null;
  /** The provider's answer shows the credential is revoked or expired: `failing` at once (§17.44.3). */
  revoked?: boolean;
}

/** A provider preset (Codeberg = forgejo at codeberg.org). */
export interface IntegrationPreset {
  id: string;
  label: string;
  url?: string;
  settings?: Readonly<Record<string, unknown>>;
}

/** One facet per kind, reusing the existing interfaces (registry, tracker, deploy and secrets facets come with M16–M20). */
export interface IntegrationFacets {
  git?: (cfg: IntegrationConfig) => GitProvider;
  notify?: (cfg: IntegrationConfig) => NotificationChannel;
  ai?: (cfg: IntegrationConfig) => ProviderAdapter;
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
  /** Whether `url` is required (false for Claude subscriptions, web push, …). */
  readonly needsUrl?: boolean;
  /** Capabilities the credential has now (§17.44.3 names), with missing scopes. */
  detect(cfg: IntegrationConfig): Promise<readonly IntegrationCapability[]>;
  /** Full connection test: reachability, version, identity, capabilities. */
  test(cfg: IntegrationConfig): Promise<IntegrationTestOutcome>;
  /** The cheapest authenticated call, for the periodic check. */
  health(cfg: IntegrationConfig): Promise<IntegrationHealthOutcome>;
  readonly facets?: IntegrationFacets;
}
