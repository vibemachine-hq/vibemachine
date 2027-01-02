/**
 * Built-in extensions of the master (SPEC §17.4, docs/EXTENDING.md). The only module besides the implementations'
 * own folders that may name concrete implementations; core code asks the registry for an interface by name or
 * capability. Node-side built-ins (runtimes, provider adapters) are registered by the node daemon (M2).
 */
import {
  CLONE_FROM_URL,
  ExtensionRegistry,
  NoGitProvider,
  type GitProvider,
  type IntegrationConfig,
  type IntegrationKind,
} from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { MasterEnv } from './env.js';
import { join } from 'node:path';
import { BuiltinGitProvider } from './git/builtin.js';
import { BitbucketIntegrationAdapter } from './git/bitbucket-adapter.js';
import { BuiltinGitIntegrationAdapter } from './git/builtin-adapter.js';
import { ForgejoIntegrationAdapter } from './git/forgejo-adapter.js';
import { GiteaIntegrationAdapter } from './git/gitea-adapter.js';
import { GitHubIntegrationAdapter } from './git/github-adapter.js';
import { GitLabIntegrationAdapter } from './git/gitlab-adapter.js';
import { createGitProvider, createHostedProvider, type HostedProviderConfig } from './git/factory.js';
import { DEPLOY_PROVIDERS, DeployIntegrationAdapter } from './integrations/deploy-adapter.js';
import { DiscordIntegrationAdapter } from './integrations/notify-discord.js';
import { MatrixIntegrationAdapter } from './integrations/notify-matrix.js';
import { SlackIntegrationAdapter } from './integrations/notify-slack.js';
import { SmtpIntegrationAdapter } from './integrations/notify-smtp.js';
import { WebhookIntegrationAdapter } from './integrations/notify-webhook.js';
import { NtfyIntegrationAdapter } from './integrations/notify-ntfy.js';
import { VaultIntegrationAdapter } from './integrations/secrets-vault.js';
import { JiraIntegrationAdapter } from './integrations/tracker-jira.js';
import { PlaneIntegrationAdapter } from './integrations/tracker-plane.js';
import { TelegramIntegrationAdapter } from './integrations/notify-telegram.js';
import { WebpushIntegrationAdapter, type WebpushDeps } from './integrations/notify-webpush.js';
import type { BuiltinRegistryDeps } from './registry/facet.js';
import { DockerhubRegistryAdapter } from './registry/dockerhub-adapter.js';
import { GhcrRegistryAdapter } from './registry/ghcr-adapter.js';
import { HarborRegistryAdapter } from './registry/harbor-adapter.js';
import { OciRegistryAdapter } from './registry/oci-adapter.js';
import type { SecretVault } from './secrets/index.js';
import type { FetchLike as ProviderFetch } from './integrations/ai-accounts.js';

export interface MasterExtensionsInput {
  env: Pick<MasterEnv, 'gitProvider' | 'giteaUrl' | 'giteaOwner' | 'giteaTokenSecret'> &
    Partial<Pick<MasterEnv, 'dataDir' | 'gitBaseUrl'>>;
  vault: Pick<SecretVault, 'reveal'> | undefined;
  /** Pre-filled registry (tests, plugins): its entries win over built-ins with the same name. */
  registry?: ExtensionRegistry;
  /** Process environment for test-only switches (default `process.env`). */
  processEnv?: NodeJS.ProcessEnv;
  /** The master's built-in registry (VM-834), set once the app has one: the `vibemachine` adapter's registry facet. */
  builtinRegistry?: () => BuiltinRegistryDeps | undefined;
  /** The push service behind the `webpush` adapter (VM-838), set once the app has one. */
  webpush?: () => WebpushDeps | undefined;
}

/**
 * Test-only integration adapter (task VM-1037): `VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_INTEGRATIONS=1` register provider
 * `fake` (git, registry, notify; scripted answers, no network) so UI e2e can add, test and remove an integration.
 * Refused without `VIBEM_TESTING=1`, like the node's replay runtime.
 */
export function fakeIntegrationsEnabled(processEnv: NodeJS.ProcessEnv): boolean {
  return processEnv.VIBEM_TESTING === '1' && processEnv.VIBEM_TEST_FAKE_INTEGRATIONS === '1';
}

/**
 * The AI providers' model lists on a test master with fake integrations (VM-2216): the API key check of an added
 * account (VM-2189) never reaches the real provider from UI e2e. Every key is accepted, except one containing
 * `refused` (HTTP 401, the refused-key path); a key containing `unreachable` fails like a network error.
 */
export const fakeProviderFetch: ProviderFetch = (_url, init) => {
  const auth = `${init.headers['x-api-key'] ?? ''} ${init.headers.authorization ?? ''}`;
  if (auth.includes('unreachable')) return Promise.reject(new Error('fake provider not reachable'));
  if (auth.includes('refused')) return Promise.resolve({ status: 401, ok: false, json: () => Promise.resolve({}) });
  return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ data: [] }) });
};

/**
 * Registers the master's built-ins (git: `none`, `builtin` with a data dir, `gitea` when configured) and the git
 * integration adapters (task VM-828): `gitea`, `forgejo` (VM-829), `github` (VM-830), `gitlab` (VM-831) and `bitbucket` (VM-1160) always (the owner may add
 * instances) and `vibemachine` with the built-in server. The env Gitea is built through the `gitea` adapter's git facet, like every added one.
 */
export function registerMasterBuiltins({
  env,
  vault,
  registry = new ExtensionRegistry(),
  processEnv = process.env,
  builtinRegistry,
  webpush,
}: MasterExtensionsInput) {
  registry.registerBuiltin('git', new NoGitProvider());
  registry.registerBuiltin('adapter', new GiteaIntegrationAdapter());
  // Forgejo (+ the Codeberg preset, VM-829): Gitea's API and provider code, its own server check.
  registry.registerBuiltin('adapter', new ForgejoIntegrationAdapter());
  // GitHub (VM-830): added GitHub hosts are built through its git facet (hostedFactory).
  registry.registerBuiltin('adapter', new GitHubIntegrationAdapter());
  // GitLab (VM-831): gitlab.com and self-managed, built the same way.
  registry.registerBuiltin('adapter', new GitLabIntegrationAdapter());
  // Bitbucket Cloud (VM-1160): reachable as an integration (ops, Test, health); not a legacy git provider kind.
  registry.registerBuiltin('adapter', new BitbucketIntegrationAdapter());
  // Any OCI registry (VM-834): an external registry setting whose host has no adapter of its own.
  registry.registerBuiltin('adapter', new OciRegistryAdapter());
  // Harbor (VM-835): robot accounts, catalog and cleanup through the Harbor API.
  registry.registerBuiltin('adapter', new HarborRegistryAdapter());
  // GHCR and Docker Hub (VM-836): catalog and cleanup through their APIs.
  registry.registerBuiltin('adapter', new GhcrRegistryAdapter());
  registry.registerBuiltin('adapter', new DockerhubRegistryAdapter());
  // Notification channels (VM-838): the push service sends through their notify facets.
  registry.registerBuiltin('adapter', new NtfyIntegrationAdapter());
  // HashiCorp Vault as a secret backend (VM-852): external secret refs `<integration>:<mount>/<path>#<key>`.
  registry.registerBuiltin('adapter', new VaultIntegrationAdapter());
  // Jira Cloud as an issue tracker (VM-846): the issue source of a project's synced repos (role issue_sources).
  registry.registerBuiltin('adapter', new JiraIntegrationAdapter());
  // Plane (cloud or self-hosted) as an issue tracker (VM-847).
  registry.registerBuiltin('adapter', new PlaneIntegrationAdapter());
  // Deploy targets (VM-2703): Test and health log in as a pipeline's dry-run does.
  for (const p of DEPLOY_PROVIDERS) registry.registerBuiltin('adapter', new DeployIntegrationAdapter(p));
  registry.registerBuiltin('adapter', new TelegramIntegrationAdapter());
  registry.registerBuiltin('adapter', new DiscordIntegrationAdapter());
  registry.registerBuiltin('adapter', new SlackIntegrationAdapter());
  registry.registerBuiltin('adapter', new MatrixIntegrationAdapter());
  registry.registerBuiltin('adapter', new SmtpIntegrationAdapter());
  registry.registerBuiltin('adapter', new WebhookIntegrationAdapter());
  registry.registerBuiltin('adapter', new WebpushIntegrationAdapter(() => webpush?.()));
  // Built-in hosting on the master (task 322): repos in <data>/git, served at /git/<name>.git.
  if (env.dataDir && env.gitBaseUrl) {
    registry.registerBuiltin(
      'git',
      new BuiltinGitProvider({ root: join(env.dataDir, 'git'), baseUrl: env.gitBaseUrl }),
    );
    // The adapter wraps the registered provider (a plugin's replacement included): one token store, one merge queue.
    registry.registerBuiltin(
      'adapter',
      new BuiltinGitIntegrationAdapter(
        () => registry.require('git', 'builtin'),
        () => builtinRegistry?.(),
      ),
    );
  }
  // Gitea is available whenever its URL is configured; VIBEM_GIT_PROVIDER picks the active one.
  if (env.giteaUrl) {
    registry.registerBuiltin(
      'git',
      giteaFactory(
        vault,
        registry,
      )({
        url: env.giteaUrl,
        owner: env.giteaOwner ?? null,
        tokenSecret: env.giteaTokenSecret,
      }),
    );
  }
  if (fakeIntegrationsEnabled(processEnv)) {
    registry.registerBuiltin('adapter', new FakeIntegrationAdapter('fake', ['git', 'registry', 'notify']));
  }
  return registry;
}

/** The active git provider: `VIBEM_GIT_PROVIDER` looked up in the registry (unknown name → startup error). */
export function selectGitProvider(registry: ExtensionRegistry, env: Pick<MasterEnv, 'gitProvider'>): GitProvider {
  return registry.require('git', env.gitProvider);
}

/**
 * Builds a Gitea instance (the env one, and those the owner adds at runtime: decision 59, task 411) through the
 * `gitea` integration adapter's git facet (task VM-828); its token is read from the vault on every call, as before.
 * Without that adapter in `registry` (a plugin replaced it with one lacking a git facet) the provider is built directly.
 */
export function giteaFactory(
  vault: Pick<SecretVault, 'reveal'> | undefined,
  registry?: ExtensionRegistry,
  /** The integration row of a provider record by its name, read on every call: the record has no clone setting. */
  rowConfig?: (name: string) => IntegrationConfig | undefined,
) {
  return (cfg: { url: string; owner: string | null; tokenSecret: string | null; name?: string }): GitProvider => {
    const facet = registry?.get('adapter', 'gitea')?.facets?.git;
    if (!facet) {
      return createGitProvider(
        {
          gitProvider: 'gitea',
          giteaUrl: cfg.url,
          giteaOwner: cfg.owner ?? undefined,
          giteaTokenSecret: cfg.tokenSecret ?? '',
        },
        vault,
      );
    }
    if (!cfg.url) return new NoGitProvider();
    const { name } = cfg;
    return facet(
      vaultBackedConfig({
        name: 'gitea',
        provider: 'gitea',
        kinds: ['git'],
        url: cfg.url,
        settings: recordSettings(cfg.owner, () => (name ? rowConfig?.(name) : undefined)),
        secretName: cfg.tokenSecret,
        vault,
      }),
    );
  };
}

/** A provider record's settings: its owner, and live from its integration row what the record does not hold (VM-3182). */
function recordSettings(owner: string | null, row: () => IntegrationConfig | undefined): Record<string, unknown> {
  return {
    ...(owner ? { owner } : {}),
    get [CLONE_FROM_URL]() {
      return row()?.settings[CLONE_FROM_URL];
    },
  };
}

/**
 * An adapter config whose secret is read from the vault on every access (task VM-828): the platform's long-lived
 * providers see a rotated or newly set token at once, exactly like the providers built before the adapters.
 */
export function vaultBackedConfig(input: {
  name: string;
  provider: string;
  kinds: readonly IntegrationKind[];
  url: string | null;
  settings: Record<string, unknown>;
  secretName: string | null;
  vault: Pick<SecretVault, 'reveal'> | undefined;
}): IntegrationConfig {
  const { secretName, vault } = input;
  return {
    id: `legacy:${input.name}`,
    name: input.name,
    provider: input.provider,
    kinds: input.kinds,
    url: input.url,
    settings: input.settings,
    auth: {
      method: secretName ? 'token' : 'none',
      username: null,
      get secret(): string | null {
        if (!vault || !secretName) return null;
        try {
          return vault.reveal(secretName) ?? null;
        } catch {
          return null;
        }
      },
      extra: {},
    },
  };
}

/**
 * Builds a GitHub or GitLab instance the owner added at runtime (task VM-16); its token is read from the vault on every
 * call. GitHub and GitLab go through their integration adapters' git facets (tasks VM-830, VM-831), like Gitea;
 * without that adapter (a plugin replaced it with one lacking a facet) the provider is built directly.
 */
export function hostedFactory(
  vault: Pick<SecretVault, 'reveal'> | undefined,
  registry?: ExtensionRegistry,
  /**
   * The integration row of a provider record by its name (VM-1159), read on every call: a row with auth method
   * `app` (a GitHub App) gives the facet its auth and settings — the record only knows a token secret.
   */
  rowConfig?: (name: string) => IntegrationConfig | undefined,
) {
  return (cfg: HostedProviderConfig): GitProvider => {
    const facet = registry?.get('adapter', cfg.kind)?.facets?.git;
    if (!facet) return createHostedProvider(cfg, vault);
    const base = vaultBackedConfig({
      name: cfg.kind,
      provider: cfg.kind,
      kinds: ['git'],
      url: cfg.url,
      settings: recordSettings(cfg.owner, () => (cfg.name ? rowConfig?.(cfg.name) : undefined)),
      secretName: cfg.tokenSecret,
      vault,
    });
    if (!rowConfig || !cfg.name) return facet(base);
    const name = cfg.name;
    const app = (): IntegrationConfig | undefined => {
      const row = rowConfig(name);
      return row?.auth.method === 'app' ? row : undefined;
    };
    return facet({
      id: base.id,
      name: base.name,
      provider: base.provider,
      kinds: base.kinds,
      url: base.url,
      get settings() {
        return app()?.settings ?? base.settings;
      },
      get auth() {
        return app()?.auth ?? base.auth;
      },
    });
  };
}
