import { describe, expect, it } from 'vitest';
import { NO_REGISTRY, registryOfRow, type RegistryRow } from './of-row.js';

const row = (over: Partial<RegistryRow>): RegistryRow => ({
  source: 'owner',
  provider: 'oci',
  migrated_table: null,
  migrated_key: null,
  kinds: ['registry'],
  url: 'https://registry.example.com',
  auth: { method: 'basic', username: 'ci', secret: 'REG_TOKEN', extra: {} },
  settings: {},
  ...over,
});

const none = NO_REGISTRY;

describe('registryOfRow (VM-1694, the whole setting since VM-1695)', () => {
  it('no row is none; the built-in row is builtin with its address and namespace', () => {
    expect(registryOfRow(null)).toEqual(none);
    expect(
      registryOfRow(row({ source: 'builtin', provider: 'vibemachine', kinds: ['git', 'registry'], url: null })),
    ).toEqual({ ...none, kind: 'builtin' });
    // The address nodes reach it by and the namespace live on the row (a project's own built-in row too).
    expect(
      registryOfRow(
        row({ provider: 'vibemachine', url: 'https://vm.example.com:3100', settings: { namespace: 'team' } }),
      ),
    ).toEqual({ ...none, kind: 'builtin', url: 'https://vm.example.com:3100', namespace: 'team' });
  });

  it("a Gitea git provider's row is gitea with that provider and its registry values", () => {
    const gitea = row({
      source: 'migrated',
      provider: 'gitea',
      migrated_table: 'git_providers',
      migrated_key: 'home',
      kinds: ['git', 'registry'],
      auth: { method: 'token', username: null, secret: 'GITEA_TOKEN', extra: {} },
    });
    expect(registryOfRow(gitea)).toEqual({ ...none, kind: 'gitea', provider: 'home' });
    expect(
      registryOfRow({
        ...gitea,
        settings: { owner: 'org', registry_namespace: 'images' },
        auth: {
          method: 'token',
          username: 'bot',
          secret: 'GITEA_TOKEN',
          extra: { registry: 'PKG', pull_secret: 'PULL' },
        },
      }),
    ).toEqual({
      kind: 'gitea',
      provider: 'home',
      url: null,
      namespace: 'images',
      username: 'bot',
      secret: 'PKG',
      pull_secret: 'PULL',
    });
    // A project's own login on a Gitea's Packages: a registry row naming the git provider.
    expect(
      registryOfRow(
        row({
          provider: 'gitea',
          url: 'https://gitea.example.com',
          settings: { git_provider: 'home', namespace: 'shop' },
          auth: { method: 'basic', username: 'shop-bot', secret: 'SHOP_PKG', extra: {} },
        }),
      ),
    ).toEqual({
      kind: 'gitea',
      provider: 'home',
      url: null,
      namespace: 'shop',
      username: 'shop-bot',
      secret: 'SHOP_PKG',
      pull_secret: null,
    });
  });

  it('a GitLab row is its registry with the images project; a self-managed one without registry_url is none of it', () => {
    const gitlab = row({
      provider: 'gitlab',
      kinds: ['git', 'registry'],
      url: 'https://gitlab.com',
      auth: { method: 'token', username: null, secret: 'GL_TOKEN', extra: { pull_secret: 'GL_PULL' } },
      settings: { owner: 'My-Group' },
    });
    expect(registryOfRow(gitlab)).toEqual({
      kind: 'external',
      provider: null,
      url: 'https://registry.gitlab.com',
      username: 'vibemachine',
      secret: 'GL_TOKEN',
      namespace: 'my-group/vibemachine-images',
      pull_secret: 'GL_PULL',
    });
    expect(registryOfRow({ ...gitlab, url: 'https://gitlab.example.com' })).toBeUndefined();
    expect(registryOfRow({ ...gitlab, kinds: ['git'] })).toBeUndefined();
  });

  it('any other registry row with a URL is external; without the kind or a URL it is no registry', () => {
    expect(registryOfRow(row({ settings: { namespace: 'team' } }))).toEqual({
      ...none,
      kind: 'external',
      url: 'https://registry.example.com',
      username: 'ci',
      secret: 'REG_TOKEN',
      namespace: 'team',
    });
    expect(
      registryOfRow(row({ auth: { method: 'none', username: null, secret: null, extra: { pull_secret: 'PULL' } } })),
    ).toEqual({ ...none, kind: 'external', url: 'https://registry.example.com', pull_secret: 'PULL' });
    expect(registryOfRow(row({ url: null }))).toBeUndefined();
    expect(registryOfRow(row({ kinds: ['notify'] }))).toBeUndefined();
  });
});
