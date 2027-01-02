// GitLab's container registry as the `registry` facet of the `gitlab` adapter (task VM-837), on the registry contract:
//  - in the normal gate against the fake GitLab of `fake-gitlab-registry.ts` (its REST registry API and /v2/ over the
//    master's real built-in registry), as a group's images project and as a user's;
//  - live against a GitLab with its registry on (gitlab.com with a test account, or GitLab CE with
//    `registry_external_url`; never the gate): VIBEM_IT_GITLAB_REGISTRY_TOKEN (api, read_registry, write_registry),
//    VIBEM_IT_GITLAB_REGISTRY_PROJECT (an existing project, group/project, whose registry the suite pushes to and
//    cleans), [VIBEM_IT_GITLAB_URL (default gitlab.com), VIBEM_IT_GITLAB_REGISTRY_URL (default registry.gitlab.com)].
// Plus: one GitLab integration serving a project as git host and registry, and the registry setting on a GitLab
// registry going through the adapter.
import { ExtensionRegistry, type IntegrationConfig } from '@vibem/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/git/fetch.js';
import { GitLabIntegrationAdapter } from '../src/git/gitlab-adapter.js';
import {
  GITLAB_COM_REGISTRY,
  gitlabRegistryNamespace,
  gitlabRegistryOrigin,
  gitlabUrlOfRegistry,
} from '../src/git/gitlab-registry.js';
import type { GitLabProvider } from '../src/git/gitlab.js';
import { EventBus } from '../src/events/index.js';
import { IntegrationService } from '../src/integrations/service.js';
import { Redactor } from '../src/redact.js';
import { CatalogError } from '../src/registry/catalog.js';
import { OciRegistryAdapter } from '../src/registry/oci-adapter.js';
import { RegistryService } from '../src/registry/service.js';
import { InlineSecrets, SecretVault } from '../src/secrets/index.js';
import { memoryDb } from './db.js';
import { startFakeGitlab, type FakeGitlab } from './fake-gitlab-registry.js';
import { contractConfig } from './integration-contract.js';
import { CONTRACT_IMAGE, describeRegistryFacetContract, pushContractImage } from './registry-contract.js';
import { setRegistry, type RegistryInput } from './registry-setting.js';

const TOKEN = 'fake-gitlab-api-token-not-real'; // secret-scan: allow (fake)
const NO_DELETE = 'fake-gitlab-registry-only-not-real'; // secret-scan: allow (fake)
const USER_TOKEN = 'fake-gitlab-user-token-not-real'; // secret-scan: allow (fake)
const WRONG = 'wrong-gitlab-token-not-real'; // secret-scan: allow (fake)

const refused: FetchLike = () =>
  Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));

const fakes: FakeGitlab[] = [];
afterAll(async () => {
  for (const f of fakes.splice(0)) await f.close();
});

const PROJECTS = [
  'vibem-it/vibemachine-images',
  'vibem-it/app',
  'vibem-it/vibem-contract-run',
  'ann/vibem-contract-run',
];
const gitlab = (projects: string[] = PROJECTS) =>
  startFakeGitlab({
    groups: ['vibem-it'],
    projects,
    tokens: {
      [TOKEN]: { username: 'vibem-bot', scopes: ['api', 'read_registry', 'write_registry'] },
      [NO_DELETE]: { username: 'vibem-bot', scopes: ['read_api', 'read_registry', 'write_registry'] },
      [USER_TOKEN]: { username: 'ann', scopes: ['api', 'read_registry', 'write_registry'] },
    },
  }).then((f) => (fakes.push(f), f));

const cfg = (token: string, settings: Record<string, unknown> = { owner: 'vibem-it' }, url = 'https://gitlab.com') =>
  contractConfig({ name: 'gitlab', kinds: ['git', 'registry', 'tracker'] }, token, { url, settings });

describeRegistryFacetContract('gitlab adapter registry facet on the fake GitLab (group images project)', async () => {
  const f = await gitlab();
  const adapter = new GitLabIntegrationAdapter({ fetch: f.fetch });
  return {
    facet: adapter.facets.registry(cfg(TOKEN)),
    rejected: adapter.facets.registry(cfg(WRONG)),
    fetch: f.fetch,
    secrets: [TOKEN],
  };
});

describeRegistryFacetContract('gitlab adapter registry facet on the fake GitLab (group namespace)', async () => {
  const f = await gitlab();
  const adapter = new GitLabIntegrationAdapter({ fetch: f.fetch });
  // A group as the namespace: each image in the project of its name, listed through the group's registry.
  const settings = { owner: 'vibem-it', registry_namespace: 'vibem-it' };
  return {
    facet: adapter.facets.registry(cfg(TOKEN, settings)),
    rejected: adapter.facets.registry(cfg(WRONG, settings)),
    fetch: f.fetch,
    secrets: [TOKEN],
  };
});

describeRegistryFacetContract('gitlab adapter registry facet on the fake GitLab (user namespace)', async () => {
  const f = await gitlab();
  const adapter = new GitLabIntegrationAdapter({ fetch: f.fetch });
  // A user as the namespace: listed through the user's projects.
  const settings = { registry_namespace: 'ann' };
  return {
    facet: adapter.facets.registry(cfg(USER_TOKEN, settings)),
    rejected: adapter.facets.registry(cfg(WRONG, settings)),
    fetch: f.fetch,
    secrets: [USER_TOKEN],
  };
});

describe('gitlab registry facet (VM-837)', () => {
  it('address and namespace: gitlab.com, a self-managed registry_url, the images project', () => {
    expect(gitlabRegistryOrigin({ url: 'https://gitlab.com', settings: {} })).toBe(GITLAB_COM_REGISTRY);
    expect(gitlabRegistryOrigin({ url: null, settings: {} })).toBe(GITLAB_COM_REGISTRY);
    expect(gitlabRegistryOrigin({ url: 'https://gitlab.example.com', settings: {} })).toBeNull();
    expect(
      gitlabRegistryOrigin({
        url: 'https://gitlab.example.com',
        settings: { registry_url: 'https://gitlab.example.com:5050/' },
      }),
    ).toBe('https://gitlab.example.com:5050');
    expect(gitlabRegistryNamespace({ settings: { owner: 'Team/Sub' } })).toBe('team/sub/vibemachine-images');
    expect(gitlabRegistryNamespace({ settings: { owner: 'team', registry_namespace: '/team/images/' } })).toBe(
      'team/images',
    );
    expect(gitlabRegistryNamespace({ settings: {} })).toBeNull();
    expect(gitlabUrlOfRegistry('https://registry.gitlab.com')).toBe('https://gitlab.com');
    expect(gitlabUrlOfRegistry('https://registry.example.com')).toBeNull();
  });

  it('a self-managed GitLab without registry_url says to set it; logins carry the token, pulls the pull secret', () => {
    const adapter = new GitLabIntegrationAdapter({ fetch: refused });
    expect(() => adapter.facets.registry(cfg(TOKEN, { owner: 'team' }, 'https://gitlab.example.com'))).toThrow(
      /set settings.registry_url/,
    );
    const facet = adapter.facets.registry(
      cfg(TOKEN, { owner: 'team', registry_url: 'https://registry.gitlab.example.com' }, 'https://gitlab.example.com'),
    );
    expect(facet).toMatchObject({
      host: 'registry.gitlab.example.com',
      origin: 'https://registry.gitlab.example.com',
      namespace: 'team/vibemachine-images',
    });
    expect(facet.login({ sub: 's', repos: ['x'], ttlMs: 1000 })).toEqual({ username: 'vibemachine', password: TOKEN });
    expect(facet.login({ sub: 's', repos: ['x'], ttlMs: 1000, pullOnly: true })).toEqual({
      username: null,
      password: null,
    });
    const withPull = adapter.facets.registry({
      ...cfg(TOKEN, { owner: 'team', pull_username: 'gitlab+deploy-token-1' }),
      auth: { method: 'token', secret: TOKEN, username: null, extra: { pull_secret: 'deploy-token-value' } },
    } as IntegrationConfig);
    expect(withPull.login({ sub: 's', repos: ['x'], ttlMs: 1000, pullOnly: true })).toEqual({
      username: 'gitlab+deploy-token-1',
      password: 'deploy-token-value',
    });
  });

  it('a token without api cannot delete tags: unsupported, the tag stays', async () => {
    const f = await gitlab();
    const facet = new GitLabIntegrationAdapter({ fetch: f.fetch }).facets.registry(cfg(NO_DELETE));
    const name = `${facet.namespace}/web`;
    await pushContractImage(f.fetch, facet.origin, name, 'v1', facet.login({ sub: 't', repos: ['web'], ttlMs: 1 }));
    expect(await facet.repositories(`${facet.namespace}/`)).toEqual([name]);
    const err = await facet.remove(name, CONTRACT_IMAGE.digest).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CatalogError);
    expect((err as CatalogError).reason).toBe('unsupported');
    expect(await facet.tags(name)).toEqual(['v1']);
  });

  it('pushing outside an existing project fails like GitLab (no project is created)', async () => {
    const f = await gitlab(['vibem-it/app']);
    const facet = new GitLabIntegrationAdapter({ fetch: f.fetch }).facets.registry(cfg(TOKEN));
    await expect(
      pushContractImage(
        f.fetch,
        facet.origin,
        `${facet.namespace}/web`,
        'v1',
        facet.login({ sub: 't', repos: [], ttlMs: 1 }),
      ),
    ).rejects.toThrow();
  });
});

describe('one GitLab integration serves a project as git host and registry (VM-837)', () => {
  it('git repos and the images of the same integration and token; the registry setting goes through it', async () => {
    const f = await gitlab();
    const db = memoryDb();
    try {
      const events = new EventBus({ repos: db.repos, transaction: db.transaction });
      const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor: new Redactor() });
      const adapters = new ExtensionRegistry();
      const adapter = new GitLabIntegrationAdapter({ fetch: f.fetch });
      adapters.registerBuiltin('adapter', adapter);
      adapters.registerBuiltin('adapter', new OciRegistryAdapter({ fetch: refused }));
      const integrations = new IntegrationService({
        repos: db.repos,
        registry: adapters,
        vault,
        inline: new InlineSecrets(vault, events),
        events,
      });
      const row = integrations.create(
        {
          name: 'gitlab',
          provider: 'gitlab',
          kinds: ['git', 'registry', 'tracker'],
          url: 'https://gitlab.com',
          auth: { method: 'token', secret: { value: TOKEN } },
          settings: { owner: 'vibem-it' },
        },
        'owner',
      );
      expect(row.kinds).toEqual(['git', 'registry', 'tracker']);
      const config = integrations.adapterConfig(integrations.rowOf('gitlab'));

      // Git: the project's repo on this integration.
      const git = adapter.facets.git(config) as GitLabProvider;
      expect((await git.createRepo({ name: 'shop-app' })).fullName).toBe('vibem-it/shop-app');
      expect(f.projects()).toContain('vibem-it/shop-app');

      // Registry: the project's images in the images project, with the same token.
      const facet = adapter.facets.registry(config);
      const push = facet.login({ sub: 'project:shop', repos: ['shop-*'], ttlMs: 60_000 });
      expect(push.password).toBe(TOKEN);
      await pushContractImage(f.fetch, facet.origin, `${facet.namespace}/shop-web`, 'r1', push);
      expect(await facet.repositories(`${facet.namespace}/`)).toEqual(['vibem-it/vibemachine-images/shop-web']);

      // The registry setting on registry.gitlab.com (as the registry role writes it) uses the gitlab adapter.
      vault.put({ name: 'GL', value: TOKEN });
      const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
      setRegistry(db, {
        kind: 'external',
        url: GITLAB_COM_REGISTRY,
        namespace: 'vibem-it/vibemachine-images',
        username: 'vibemachine',
        secret: 'GL',
      } as RegistryInput);
      const registry = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });
      expect(registry.imageAccess(project).access).toMatchObject({
        registry: 'registry.gitlab.com',
        prefix: 'registry.gitlab.com/vibem-it/vibemachine-images/shop-',
        password: TOKEN,
      });
      const seen = f.seen.length;
      expect(await registry.facet(project).tags('vibem-it/vibemachine-images/shop-web')).toEqual(['r1']);
      expect(f.seen.slice(seen).some((l) => l.startsWith('GET gitlab.com/api/v4/projects/'))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('a self-managed GitLab registry setting finds its GitLab through the integration', async () => {
    const f = await startFakeGitlab({
      url: 'https://gitlab.example.com',
      registry: 'https://registry.gitlab.example.com',
      groups: ['team'],
      projects: ['team/images'],
      tokens: { [TOKEN]: { username: 'vibem-bot', scopes: ['api', 'read_registry', 'write_registry'] } },
    });
    fakes.push(f);
    const db = memoryDb();
    try {
      const events = new EventBus({ repos: db.repos, transaction: db.transaction });
      const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 9), redactor: new Redactor() });
      const adapters = new ExtensionRegistry().register('adapter', new GitLabIntegrationAdapter({ fetch: f.fetch }));
      const integrations = new IntegrationService({
        repos: db.repos,
        registry: adapters,
        vault,
        inline: new InlineSecrets(vault, events),
        events,
      });
      integrations.create(
        {
          name: 'gl-team',
          provider: 'gitlab',
          url: 'https://gitlab.example.com',
          auth: { method: 'token', secret: { value: TOKEN } },
          settings: {
            owner: 'team',
            registry_url: 'https://registry.gitlab.example.com',
            registry_namespace: 'team/images',
          },
        },
        'owner',
      );
      vault.put({ name: 'GL', value: TOKEN });
      const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
      setRegistry(db, {
        kind: 'external',
        url: 'https://registry.gitlab.example.com',
        namespace: 'team/images',
        username: 'vibemachine',
        secret: 'GL',
      } as RegistryInput);
      const registry = new RegistryService({ repos: db.repos, gitProviders: { list: () => [] }, vault, adapters });
      expect(await registry.facet(project).repositories('team/images/')).toEqual([]);
      expect(f.seen).toContain(
        'GET gitlab.example.com/api/v4/projects/team%2Fimages/registry/repositories?per_page=100&page=1',
      );
    } finally {
      db.close();
    }
  });
});

// ── live (owner check or the nightly GitLab suite; never the gate) ───────────

const LIVE_TOKEN = process.env.VIBEM_IT_GITLAB_REGISTRY_TOKEN; // secret-scan: allow (env reference)
const LIVE_PROJECT = process.env.VIBEM_IT_GITLAB_REGISTRY_PROJECT;
if (LIVE_TOKEN && LIVE_PROJECT) {
  const url = process.env.VIBEM_IT_GITLAB_URL ?? 'https://gitlab.com';
  const registryUrl = process.env.VIBEM_IT_GITLAB_REGISTRY_URL;
  const live = (token: string) =>
    cfg(token, { registry_namespace: LIVE_PROJECT, ...(registryUrl ? { registry_url: registryUrl } : {}) }, url);
  describeRegistryFacetContract('gitlab registry live', () => {
    const adapter = new GitLabIntegrationAdapter();
    return {
      facet: adapter.facets.registry(live(LIVE_TOKEN)),
      rejected: adapter.facets.registry(live(WRONG)),
      fetch: (u, init) => fetch(u, init),
      secrets: [LIVE_TOKEN],
      repository: `vibem-contract-${Date.now().toString(36)}`,
    };
  });
}
