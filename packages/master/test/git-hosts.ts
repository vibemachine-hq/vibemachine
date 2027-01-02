/**
 * A `GitProviderService` on real integrations (VM-3179), as `app.ts` wires it, with stand-in providers: `build` is the
 * git facet of the `gitea`, `github` and `gitlab` adapters.
 */
import type { ExtensionRegistry, GitProvider, IntegrationConfig } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { MasterDatabase } from '../src/db/index.js';
import type { EventBus } from '../src/events/index.js';
import { GitProviderService, type GitProviderServiceDeps } from '../src/git/providers.js';
import { setGlobalRepoHost } from '../src/integrations/legacy.js';
import { IntegrationService } from '../src/integrations/service.js';

class FakeHostAdapter extends FakeIntegrationAdapter {
  readonly facets: { git: (cfg: IntegrationConfig) => GitProvider };
  constructor(name: string, build: (cfg: IntegrationConfig) => GitProvider) {
    super(name, ['git', 'registry', 'tracker']);
    this.facets = { git: build };
  }
}

export function gitHosts(o: {
  db: MasterDatabase;
  registry: ExtensionRegistry;
  env?: Partial<GitProviderServiceDeps['env']>;
  events?: EventBus | undefined;
  /** Absent = the adapters already in `registry`. */
  build?: (cfg: IntegrationConfig) => GitProvider;
}): { providers: GitProviderService; integrations: IntegrationService } {
  const { db, registry, build } = o;
  const events = o.events ? { events: o.events } : {};
  if (build) {
    for (const name of ['gitea', 'github', 'gitlab']) {
      registry.registerBuiltin('adapter', new FakeHostAdapter(name, build));
    }
  }
  const integrations = new IntegrationService({ repos: db.repos, registry, ...events });
  const providers = new GitProviderService({
    repos: db.repos,
    registry,
    env: {
      gitProvider: 'builtin',
      giteaUrl: undefined,
      giteaOwner: undefined,
      giteaTokenSecret: 'GITEA_ADMIN_TOKEN',
      ...o.env,
    },
    integrations: integrations.gitIntegrations((name) => setGlobalRepoHost(db, name)),
    ...events,
  });
  return { providers, integrations };
}
