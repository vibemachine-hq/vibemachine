import { describe, expect, it } from 'vitest';
import { registryOfRow, type RegistryRow } from './of-row.js';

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

describe('registryOfRow (VM-1694)', () => {
  it('no row is none; the built-in row is builtin', () => {
    expect(registryOfRow(null)).toEqual({ kind: 'none' });
    expect(
      registryOfRow(row({ source: 'builtin', provider: 'vibemachine', kinds: ['git', 'registry'], url: null })),
    ).toEqual({ kind: 'builtin' });
  });

  it("a Gitea git provider's row is gitea with that provider", () => {
    expect(
      registryOfRow(
        row({
          source: 'migrated',
          provider: 'gitea',
          migrated_table: 'git_providers',
          migrated_key: 'home',
          kinds: ['git', 'registry'],
        }),
      ),
    ).toEqual({ kind: 'gitea', provider: 'home' });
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
      kind: 'external',
      url: 'https://registry.example.com',
      username: 'ci',
      secret: 'REG_TOKEN',
      namespace: 'team',
    });
    expect(
      registryOfRow(row({ auth: { method: 'none', username: null, secret: null, extra: { pull_secret: 'PULL' } } })),
    ).toEqual({
      kind: 'external',
      url: 'https://registry.example.com',
      username: null,
      secret: null,
      namespace: null,
      pull_secret: 'PULL',
    });
    expect(registryOfRow(row({ url: null }))).toBeUndefined();
    expect(registryOfRow(row({ kinds: ['notify'] }))).toBeUndefined();
  });
});
