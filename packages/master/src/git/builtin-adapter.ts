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
  IntegrationTestOutcome,
} from '@vibem/shared';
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

export class BuiltinGitIntegrationAdapter implements IntegrationAdapter {
  readonly name = 'vibemachine';
  /** The spec's kinds for the built-in provider (its registry is the built-in registry setting, not this adapter). */
  readonly kinds: readonly IntegrationKind[] = ['git', 'registry'];
  readonly authMethods = ['none'] as const;
  readonly capabilities = { dryRun: false };
  readonly needsUrl = false;
  readonly facets = { git: (): GitProvider => this.git() };

  /**
   * `git`: the registered built-in provider, looked up on every call (one instance: its token store and merge queue
   * are shared; a provider registered in its place later is the one used).
   */
  constructor(private readonly git: () => GitProvider) {}

  private capabilityList(): IntegrationCapability[] {
    return BUILTIN_CAPABILITIES.map(([name, ok, detail]) => ({ name, ok, missing_scopes: [], detail }));
  }

  detect(): Promise<readonly IntegrationCapability[]> {
    return Promise.resolve(this.capabilityList());
  }

  async test(): Promise<IntegrationTestOutcome> {
    const s = await this.git().check();
    if (!s.ok) {
      return { ok: false, reachable: false, capabilities: [], error: shortError(s.error) };
    }
    return {
      ok: true,
      reachable: true,
      version: s.version ? `git ${s.version}` : null,
      identity: s.owner ?? null,
      capabilities: this.capabilityList(),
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
