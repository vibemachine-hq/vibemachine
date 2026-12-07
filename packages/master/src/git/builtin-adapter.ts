/**
 * Built-in git hosting on the integration core (SPEC §17.44.3, task VM-828): the `vibemachine` integration adapter.
 * Its `git` facet is the master's one {@link BuiltinGitProvider} (repos in `<data>/git`, scoped tokens, protected
 * branches, server-side merges), the same instance the platform registers as git provider `builtin`, so runs, merges
 * and push events behave as before. No credential: the master is the server (auth `none`).
 */
import type {
  IntegrationAdapter,
  IntegrationCapability,
  IntegrationHealthOutcome,
  IntegrationKind,
  IntegrationConfig,
  IntegrationTestOutcome,
  RegistryFacet,
} from '@vibem/shared';
import { builtinRegistryFacet, type BuiltinRegistryDeps } from '../registry/facet.js';
import type { GitProvider } from './provider.js';

/** Git capabilities of the built-in server (it opens no pull requests and sends no webhooks: its hooks report pushes). */
const BUILTIN_CAPABILITIES: readonly [string, boolean, string | null][] = [
  ['repos.read', true, null],
  ['repos.create', true, null],
  ['repos.delete', true, null],
  ['push', true, null],
  ['scoped_tokens', true, null],
  ['branch_protection', true, null],
  ['merge', true, null],
  ['pull_requests', false, 'the built-in server has no pull requests: runs merge on the server'],
  ['webhooks', false, 'the built-in server reports pushes through its own hooks, not webhooks'],
  ['push_events', true, null],
  ['deploy_keys', false, 'no SSH on the built-in server'],
  ['machine_account', true, null],
];

/** Registry capabilities of the built-in registry (VM-292): the master signs a token for every use. */
const BUILTIN_REGISTRY_CAPABILITIES: readonly string[] = [
  'registry.pull',
  'registry.push',
  'registry.delete',
  'registry.catalog',
];

export class BuiltinGitIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'vibemachine';
  /** The spec's kinds for the built-in provider: its git server and (VM-834) the master's own registry. */
  readonly kinds: readonly IntegrationKind[] = ['git', 'registry'];
  readonly authMethods = ['none'] as const;
  readonly capabilities = { dryRun: false };
  readonly needsUrl = false;
  readonly facets = {
    git: (): GitProvider => this.git(),
    registry: (cfg: IntegrationConfig): RegistryFacet => {
      const deps = this.registry?.();
      if (!deps) throw new Error('the built-in registry is not available on this master (no data directory)');
      return builtinRegistryFacet(cfg, deps);
    },
  };

  /**
   * `git`: the registered built-in provider, looked up on every call (one instance: its token store and merge queue
   * are shared; a provider registered in its place later is the one used). `registry`: the master's built-in registry
   * (VM-834), undefined while the master has none (no internal TLS, an in-memory test master).
   */
  constructor(
    private readonly git: () => GitProvider,
    private readonly registry?: () => BuiltinRegistryDeps | undefined,
  ) {}

  private capabilityList(cfg?: Pick<IntegrationConfig, 'kinds'>): IntegrationCapability[] {
    const has = (k: IntegrationKind) => !cfg || cfg.kinds.length === 0 || cfg.kinds.includes(k);
    const out: IntegrationCapability[] = has('git')
      ? BUILTIN_CAPABILITIES.map(([name, ok, detail]) => ({ name, ok, missing_scopes: [], detail }))
      : [];
    if (has('registry')) {
      const up = this.registry?.() !== undefined;
      for (const name of BUILTIN_REGISTRY_CAPABILITIES) {
        out.push({
          name,
          ok: up,
          missing_scopes: [],
          detail: up ? null : 'the built-in registry needs internal TLS and a data directory on the master',
        });
      }
    }
    return out;
  }

  detect(cfg?: IntegrationConfig): Promise<readonly IntegrationCapability[]> {
    return Promise.resolve(this.capabilityList(cfg));
  }

  async test(cfg?: IntegrationConfig): Promise<IntegrationTestOutcome> {
    const s = await this.git().check();
    if (!s.ok) {
      return { ok: false, reachable: false, capabilities: [], error: shortError(s.error) };
    }
    return {
      ok: true,
      reachable: true,
      version: s.version ? `git ${s.version}` : null,
      identity: s.owner ?? null,
      capabilities: this.capabilityList(cfg),
      error: null,
    };
  }

  async health(): Promise<IntegrationHealthOutcome> {
    const s = await this.git().check();
    return s.ok ? { ok: true, error: null } : { ok: false, error: shortError(s.error) };
  }
}

/** First line of a check error, capped (a failed `git` spawn may answer a long text). */
function shortError(error: string | undefined): string {
  const line = (error ?? '').split('\n')[0]?.trim() ?? '';
  return `built-in git server unavailable: ${line.slice(0, 300) || 'unknown error'}`;
}
