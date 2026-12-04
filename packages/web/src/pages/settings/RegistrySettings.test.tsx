import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { GIT_PROVIDERS_KEY } from '../../ui/git.js';
import { httpRegistryHost, RegistrySettings, VERDICT } from './RegistrySettings.js';

const row = (path: string, value: unknown, source = 'default', overridden: ConfigRow['overridden'] = []): ConfigRow =>
  ({ path, value, source, overridden }) as ConfigRow;

function rows(kind: string, source = 'default', secret: string | null = null): ConfigRow[] {
  return [
    row('registry.kind', kind, source),
    row('registry.provider', null),
    row('registry.url', kind === 'external' ? 'https://ghcr.io' : null, source),
    row('registry.namespace', null),
    row('registry.username', null),
    row('registry.secret', secret, secret ? source : 'default'),
    row('registry.pull_secret', null),
  ];
}

function editing(pending: [string, PendingEdit][] = []): ConfigEditing {
  return {
    pending: new Map(pending),
    selected: null,
    select: () => undefined,
    edit: () => undefined,
    undo: () => undefined,
    discard: () => undefined,
    submit: () => undefined,
    saving: false,
    error: null,
    invalid: false,
    fieldErrors: new Map(),
  };
}

function render(r: ConfigRow[], e = editing(), layer: 'global' | 'project' = 'global', client = new QueryClient()) {
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RegistrySettings rows={r} editing={e} layer={layer} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Settings › Registry (task VM-206)', () => {
  it('builtin (default, VM-292): url and namespace rows, the built-in panel and Test, no token rows', () => {
    const html = render(rows('builtin'));
    expect(html).toMatch(/aria-checked="true"[^>]*>builtin</);
    expect(html).toContain('data-testid="registry-builtin"');
    expect(html).toContain('/etc/docker/certs.d/');
    expect(html).toContain('registry.url');
    expect(html).toContain('registry.namespace');
    expect(html).not.toContain('registry.secret');
    expect(html).not.toContain('registry.pull_secret');
    expect(html).not.toContain('registry-http-note');
    expect(html).toContain('data-testid="registry-test"');
  });

  it('none (default): the Kind switcher, what a registry adds, no token and no Test', () => {
    const html = render(rows('none'));
    expect(html).toMatch(/role="radiogroup" aria-label="[^"]*"/);
    expect(html).toMatch(/aria-checked="true"[^>]*>none</);
    expect(html).toContain('What a registry adds');
    expect(html).not.toContain('registry.secret');
    expect(html).not.toContain('data-testid="registry-test"');
  });

  it('gitea: provider, namespace, username rows, the token field and Test', () => {
    const html = render(rows('gitea', 'global', 'REGISTRY_TOKEN'));
    for (const k of ['registry.provider', 'registry.namespace', 'registry.username', 'registry.secret']) {
      expect(html).toContain(k);
    }
    expect(html).not.toContain('data-setting="registry.url"');
    expect(html).toContain('REGISTRY_TOKEN');
    expect(html).toContain('registry.pull_secret');
    expect(html).toContain('data-testid="registry-test"');
    expect(html).not.toContain('What a registry adds');
  });

  it('external with an unsaved kind change: URL row, and Test waits for the save', () => {
    const html = render(rows('none'), editing([['registry.kind', { kind: 'set', value: 'external' }]]));
    expect(html).toContain('data-setting="registry.url"');
    expect(html).toContain('Save first: the test uses the saved setting.');
  });

  it('a plain-HTTP registry URL warns about insecure-registries; HTTPS does not (VM-291)', () => {
    expect(httpRegistryHost('http://10.0.1.5:3000')).toBe('10.0.1.5:3000');
    expect(httpRegistryHost('https://ghcr.io')).toBeNull();
    expect(httpRegistryHost(null)).toBeNull();
    const http = rows('external').map((r) =>
      r.path === 'registry.url' ? row('registry.url', 'http://10.0.1.5:3000', 'global') : r,
    );
    const html = render(http);
    expect(html).toContain('data-testid="registry-http-note"');
    expect(html).toContain('insecure-registries');
    expect(html).toContain('10.0.1.5:3000');
    expect(render(rows('external'))).not.toContain('registry-http-note');
    // Typed but not saved yet: warned already.
    expect(
      render(rows('external'), editing([['registry.url', { kind: 'set', value: 'http://reg.example.com' }]])),
    ).toContain('registry-http-note');
    expect(VERDICT.insecure_registry.label).toBe('plain HTTP refused');
  });

  it('tokens are setting rows for gitea and external alike; the pull token is global only; provider is a pick list (VM-732)', () => {
    for (const kind of ['gitea', 'external']) {
      const html = render(rows(kind));
      expect(html, kind).toContain('data-setting="registry.secret"');
      expect(html, kind).toContain('data-setting="registry.pull_secret"');
      expect(html, kind).not.toContain('Token with package read/write');
      expect(html, kind).not.toContain('Password or token');
    }
    expect(render(rows('gitea'))).toContain('read:package and write:package');
    expect(render(rows('external'))).toContain('For GHCR a token with write:packages');
    expect(render(rows('gitea'), editing(), 'project')).not.toContain('data-setting="registry.pull_secret"');
    const client = new QueryClient();
    client.setQueryData(GIT_PROVIDERS_KEY, [
      { name: 'home', kind: 'gitea' },
      { name: 'gh', kind: 'none' },
    ] as GitProviderEntry[]);
    const html = render(rows('gitea'), editing(), 'global', client);
    expect(html).toContain('<option value="home">home</option>');
    expect(html).not.toContain('<option value="gh">');
    expect(html).toContain('>default provider</option>');
  });
});
