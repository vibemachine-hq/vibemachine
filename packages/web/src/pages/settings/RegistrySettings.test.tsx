import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Integration } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigRow, PendingEdit } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { INTEGRATIONS_KEY } from '../integrations/query.js';
import { REGISTRY_USAGE_KEY } from './RegistryUsageCard.js';
import {
  afterSave,
  fieldState,
  httpRegistryHost,
  REGISTRY_ROLE,
  registryKindOf,
  registryNamespaceOf,
  RegistrySettings,
  registryUrlOf,
  typed,
  VERDICT,
} from './RegistrySettings.js';

const row = (value: unknown, source = 'default', overridden: ConfigRow['overridden'] = []): ConfigRow =>
  ({ path: REGISTRY_ROLE, value, source, overridden }) as ConfigRow;

const integration = (name: string, provider: string, extra: Partial<Integration> = {}): Integration =>
  ({
    id: `id-${name}`,
    name,
    version: 1,
    provider,
    kinds: ['registry'],
    url: null,
    auth: { method: 'none', secret: null, username: null, extra: {} },
    settings: {},
    allowed_projects: [],
    enabled: true,
    source: 'owner',
    migrated_from: null,
    ...extra,
  }) as Integration;

const ROWS = [
  integration('builtin', 'vibemachine', { kinds: ['git', 'registry'], source: 'builtin' }),
  integration('home', 'gitea', { kinds: ['git', 'registry'], url: 'https://gitea.example.com' }),
  integration('ghcr', 'ghcr', {
    url: 'https://ghcr.io',
    auth: { method: 'basic', secret: 'GHCR_TOKEN', username: 'robot', extra: {} },
    settings: { owner: 'team' },
  }),
  integration('hub', 'dockerhub', { settings: { namespace: 'acme' } }),
  integration('lab', 'oci', { url: 'http://10.0.1.5:3000' }),
  integration('gl', 'gitlab', { kinds: ['git', 'registry'], url: 'https://gitlab.com' }),
  integration('gl-own', 'gitlab', { kinds: ['git', 'registry'], url: 'https://gitlab.example.com' }),
  integration('shop-only', 'oci', { url: 'https://reg.example.com', allowed_projects: ['p1'] }),
  integration('off', 'oci', { url: 'https://off.example.com', enabled: false }),
  integration('git-only', 'github', { kinds: ['git'] }),
];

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

function render(
  r: ConfigRow[],
  e = editing(),
  layer: 'global' | 'project' = 'global',
  project?: string,
  usage?: unknown,
) {
  const client = new QueryClient();
  if (usage) client.setQueryData(REGISTRY_USAGE_KEY, usage);
  client.setQueryData(INTEGRATIONS_KEY, ROWS);
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RegistrySettings rows={r} editing={e} layer={layer} {...(project ? { project } : {})} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const selectedOf = (html: string) => /<option value="([^"]*)" selected=""/.exec(html)?.[1];

describe('Settings › Registry: the registry role picks a row (VM-206, Settings v2 VM-1695)', () => {
  it('builtin without an address: said once, at the field that sets it; the explanation is folded (VM-2803)', () => {
    const usage = { configured: false, reason: 'incomplete', message: 'raw <master host> text', address: null };
    const html = render([row('builtin')], editing(), 'global', undefined, usage);
    expect(html).toContain('No address yet. Enter the address your nodes use to reach this master.');
    expect(html).toContain('aria-describedby="registry-no-address"');
    expect(html).not.toContain('raw ');
    expect(html).toMatch(/<details[^>]*><summary[^>]*>How it works</);
    const project = render([row('builtin')], editing(), 'project', 'p1', usage);
    expect(project).toContain('No address yet. The owner enters it on ');
    expect(project).toContain('href="/integrations/registry"');
    const other = render([row('builtin')], editing(), 'global', undefined, { ...usage, reason: 'not_configured' });
    expect(other).toContain('raw ');
    expect(other).not.toContain('No address yet');
  });

  it('builtin (the default): the role picker, the built-in panel with its address editor, Test', () => {
    const html = render([row('builtin')]);
    expect(html).toContain('data-testid="registry-role"');
    expect(selectedOf(html)).toBe('builtin');
    expect(html).toContain('title="Value from: built-in"');
    expect(html).toContain('data-testid="registry-builtin"');
    expect(html).toContain('data-testid="registry-builtin-edit"');
    expect(html).toContain('/etc/docker/certs.d/');
    expect(html).toContain('data-testid="registry-test"');
    expect(html).not.toContain('registry.secret');
    expect(html).not.toContain('What a registry adds');
  });

  it('offers enabled registry rows open to every project, and none; not git-only, disabled or project-only rows', () => {
    const html = render([row('builtin')]);
    for (const n of ['builtin', 'home', 'ghcr', 'lab']) expect(html, n).toContain(`<option value="${n}"`);
    for (const n of ['off', 'git-only', 'shop-only']) expect(html, n).not.toContain(`<option value="${n}"`);
    expect(html).toContain('none: each node keeps its images');
    // A project also gets the rows allowed for it, and "use the default".
    const project = render([row('builtin')], editing(), 'project', 'p1');
    expect(project).toContain('<option value="shop-only"');
    expect(project).toContain('Use the default (builtin)');
    expect(selectedOf(project)).toBe('__default');
  });

  it('none: what a registry adds, no Test', () => {
    const html = render([row(null, 'global')]);
    expect(selectedOf(html)).toBe('__none');
    expect(html).toContain('What a registry adds');
    expect(html).not.toContain('data-testid="registry-test"');
  });

  it('an external row: its address, namespace and login, a link to edit it, Test', () => {
    const html = render([row('ghcr', 'global')]);
    expect(selectedOf(html)).toBe('ghcr');
    expect(html).toContain('data-testid="registry-row"');
    expect(html).toContain('https://ghcr.io');
    expect(html).toContain('team');
    expect(html).toContain('robot');
    expect(html).toContain('Edit ghcr on Integrations › Registry');
    expect(html).not.toContain('GHCR_TOKEN');
    expect(html).not.toContain('data-testid="registry-builtin"');
    expect(html).toContain('data-testid="registry-test"');
  });

  it('the address is where the images go, also for providers whose row stores none (VM-2885)', () => {
    expect(render([row('hub', 'global')])).toContain('https://docker.io');
    const of = (provider: string, url: string | null = null, settings: Integration['settings'] = {}) =>
      registryUrlOf({ provider, url, settings });
    expect(of('ghcr')).toBe('https://ghcr.io');
    expect(of('github')).toBe('https://ghcr.io');
    expect(of('github', 'https://github.com')).toBe('https://ghcr.io');
    expect(of('github', 'https://github.example.com')).toBeNull();
    expect(of('gitlab', 'https://gitlab.com')).toBe('https://registry.gitlab.com');
    expect(of('gitlab', 'https://gitlab.example.com')).toBeNull();
    const own = { registry_url: 'https://registry.example.com' };
    expect(of('gitlab', 'https://gitlab.example.com', own)).toBe('https://registry.example.com');
    expect(of('harbor', 'https://harbor.example.com')).toBe('https://harbor.example.com');
  });

  it('a row without a namespace says which field to fill in, not "default" (VM-2970)', () => {
    const missing = (name: string) =>
      /data-testid="registry-row-missing">([^<]*)</.exec(render([row(name, 'global')]))?.[1];
    expect(missing('gl')).toBe('gl cannot be the registry yet. Fill in “Registry project” on its integration first.');
    expect(missing('gl-own')).toContain('Fill in “Container registry URL” and “Registry project”');
    expect(missing('lab')).toContain('“Namespace”');
    expect(missing('ghcr')).toBeUndefined();
    expect(render([row('gl', 'global')])).not.toContain('>default<');
  });

  it('the namespace is the one the registry service uses (VM-2970)', () => {
    const of = (
      provider: string,
      settings: Integration['settings'] = {},
      username: string | null = null,
      migrated_from: Integration['migrated_from'] = null,
    ) =>
      registryNamespaceOf({
        provider,
        settings,
        auth: { method: 'token', secret: null, username, extra: {} },
        migrated_from,
      });
    expect(of('gitlab', { registry_namespace: '/Team/Images/' })).toBe('team/images');
    expect(of('gitlab', { owner: 'Team' })).toBe('team/vibemachine-images');
    expect(of('ghcr', {}, 'Ann')).toBe('ann');
    expect(of('dockerhub', {}, 'ann')).toBe('ann');
    expect(of('harbor', { project: 'team' })).toBe('team');
    expect(of('forgejo', { owner: 'team' })).toBe('team');
    expect(of('gitea', {}, null, { table: 'git_providers', key: 'home' })).toBe('default');
    for (const p of ['gitlab', 'ghcr', 'dockerhub', 'harbor', 'forgejo', 'gitea', 'oci']) expect(of(p), p).toBeNull();
  });

  it('an unsaved pick: unsaved, and Test waits for the save', () => {
    const html = render([row('builtin')], editing([[REGISTRY_ROLE, { kind: 'set', value: 'home' }]]));
    expect(selectedOf(html)).toBe('home');
    expect(html).toContain('unsaved');
    expect(html).toContain('Save first: the test uses the saved setting.');
    expect(html).toContain('Gitea Packages');
  });

  it('a project override shows this project; a name no row has warns', () => {
    const own = render([row('ghcr', 'project', [{ source: 'global', value: 'builtin' }])], editing(), 'project', 'p1');
    expect(selectedOf(own)).toBe('ghcr');
    expect(own).toContain('>this project<');
    expect(own).toContain('Use the default (builtin)');
    expect(render([row('gone', 'global')])).toContain('No integration is named gone');
  });

  it('a plain-HTTP registry row warns about insecure-registries; HTTPS does not (VM-291)', () => {
    expect(httpRegistryHost('http://10.0.1.5:3000')).toBe('10.0.1.5:3000');
    expect(httpRegistryHost('https://ghcr.io')).toBeNull();
    expect(httpRegistryHost(null)).toBeNull();
    const html = render([row('lab', 'global')]);
    expect(html).toContain('data-testid="registry-http-note"');
    expect(html).toContain('insecure-registries');
    expect(html).toContain('10.0.1.5:3000');
    expect(render([row('ghcr', 'global')])).not.toContain('registry-http-note');
    expect(VERDICT.insecure_registry.label).toBe('plain HTTP refused');
  });

  it('kinds of rows as the registry service maps them', () => {
    expect(registryKindOf(null)).toBe('none');
    expect(registryKindOf({ provider: 'vibemachine' })).toBe('builtin');
    expect(registryKindOf({ provider: 'gitea' })).toBe('gitea');
    expect(registryKindOf({ provider: 'ghcr' })).toBe('external');
  });
});

describe('the built-in registry changed elsewhere while its fields are open (VM-2646)', () => {
  it('a field nobody edited follows the entry; an edited one stays and says what is stored now', () => {
    expect(fieldState(null, 'team-a')).toEqual({ value: 'team-a', changed: false, newer: false });
    const edit = typed(typed(null, 'team-', ''), 'team-b', 'team-a'); // the entry changed between two keys
    expect(fieldState(edit, '')).toEqual({ value: 'team-b', changed: true, newer: false });
    expect(fieldState(edit, 'team-a')).toEqual({ value: 'team-b', changed: true, newer: true });
    expect(fieldState(edit, 'team-b')).toEqual({ value: 'team-b', changed: false, newer: false });
  });

  it('a saved edit is gone; what was typed while saving stays, over the saved value', () => {
    const edit = typed(null, 'team-b ', '');
    expect(afterSave(edit, 'team-b ')).toBeNull();
    const later = afterSave(typed(edit, 'team-bc', ''), 'team-b ');
    expect(fieldState(later, 'team-b')).toEqual({ value: 'team-bc', changed: true, newer: false });
    expect(afterSave(null, 'team-b')).toBeNull();
  });
});
