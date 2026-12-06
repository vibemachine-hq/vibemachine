/**
 * Built-in extensions of the master (SPEC §17.4, docs/EXTENDING.md). The only module besides the implementations'
 * own folders that may name concrete implementations; core code asks the registry for an interface by name or
 * capability. Node-side built-ins (runtimes, provider adapters) are registered by the node daemon (M2).
 */
import { ExtensionRegistry, NoGitProvider, type GitProvider } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { MasterEnv } from './env.js';
import { join } from 'node:path';
import { BuiltinGitProvider } from './git/builtin.js';
import { createGitProvider, createHostedProvider, type HostedProviderConfig } from './git/factory.js';
import type { SecretVault } from './secrets/index.js';

export interface MasterExtensionsInput {
  env: Pick<MasterEnv, 'gitProvider' | 'giteaUrl' | 'giteaOwner' | 'giteaTokenSecret'> &
    Partial<Pick<MasterEnv, 'dataDir' | 'gitBaseUrl'>>;
  vault: Pick<SecretVault, 'reveal'> | undefined;
  /** Pre-filled registry (tests, plugins): its entries win over built-ins with the same name. */
  registry?: ExtensionRegistry;
  /** Process environment for test-only switches (default `process.env`). */
  processEnv?: NodeJS.ProcessEnv;
}

/**
 * Test-only integration adapter (task VM-1037): `VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_INTEGRATIONS=1` register provider
 * `fake` (git, registry, notify; scripted answers, no network) so UI e2e can add, test and remove an integration.
 * Refused without `VIBEM_TESTING=1`, like the node's replay runtime.
 */
export function fakeIntegrationsEnabled(processEnv: NodeJS.ProcessEnv): boolean {
  return processEnv.VIBEM_TESTING === '1' && processEnv.VIBEM_TEST_FAKE_INTEGRATIONS === '1';
}

/** Registers the master's built-ins (git: `none`, `builtin` with a data dir, `gitea` when configured). */
export function registerMasterBuiltins({
  env,
  vault,
  registry = new ExtensionRegistry(),
  processEnv = process.env,
}: MasterExtensionsInput) {
  registry.registerBuiltin('git', new NoGitProvider());
  // Built-in hosting on the master (task 322): repos in <data>/git, served at /git/<name>.git.
  if (env.dataDir && env.gitBaseUrl) {
    registry.registerBuiltin(
      'git',
      new BuiltinGitProvider({ root: join(env.dataDir, 'git'), baseUrl: env.gitBaseUrl }),
    );
  }
  // Gitea is available whenever its URL is configured; VIBEM_GIT_PROVIDER picks the active one.
  if (env.giteaUrl) registry.registerBuiltin('git', createGitProvider({ ...env, gitProvider: 'gitea' }, vault));
  if (fakeIntegrationsEnabled(processEnv)) {
    registry.registerBuiltin('adapter', new FakeIntegrationAdapter('fake', ['git', 'registry', 'notify']));
  }
  return registry;
}

/** The active git provider: `VIBEM_GIT_PROVIDER` looked up in the registry (unknown name → startup error). */
export function selectGitProvider(registry: ExtensionRegistry, env: Pick<MasterEnv, 'gitProvider'>): GitProvider {
  return registry.require('git', env.gitProvider);
}

/** Builds a Gitea instance the owner added at runtime (decision 59, task 411); its token is read from the vault. */
export function giteaFactory(vault: Pick<SecretVault, 'reveal'> | undefined) {
  return (cfg: { url: string; owner: string | null; tokenSecret: string | null }): GitProvider =>
    createGitProvider(
      {
        gitProvider: 'gitea',
        giteaUrl: cfg.url,
        giteaOwner: cfg.owner ?? undefined,
        giteaTokenSecret: cfg.tokenSecret ?? '',
      },
      vault,
    );
}

/** Builds a GitHub or GitLab instance the owner added at runtime (task VM-16); its token is read from the vault. */
export function hostedFactory(vault: Pick<SecretVault, 'reveal'> | undefined) {
  return (cfg: HostedProviderConfig): GitProvider => createHostedProvider(cfg, vault);
}
