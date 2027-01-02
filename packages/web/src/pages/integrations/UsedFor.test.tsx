// "Used for" on integration cards (task VM-1757): which global roles a card offers and what a check writes.
import type { ConfigDocument } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { heldBy, holds, nextRoleValue, offeredRoles, rolePatch, rolesFor, UsedFor } from './UsedFor.js';

const doc = (roles: Record<string, unknown>): ConfigDocument => ({
  layer: 'global',
  project_id: null,
  data: {},
  version: 3,
  updated_at: null,
  effective: { integrations: { roles } },
});
type From = { table: string; key: string } | null;
const card = (
  entry: { name: string; kinds: string[]; enabled: boolean; migrated_from?: From },
  roles: Record<string, unknown>,
) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <UsedFor entry={entry as never} config={doc(roles)} />
    </QueryClientProvider>,
  );

describe('UsedFor (VM-1757)', () => {
  it('offers the roles of the card kinds; ai and secrets have none', () => {
    expect(rolesFor(['git'])).toEqual(['repo_host']);
    expect(rolesFor(['git', 'registry', 'tracker'])).toEqual(['repo_host', 'registry', 'issue_sources']);
    expect(rolesFor(['notify'])).toEqual(['notify']);
    expect(rolesFor(['deploy'])).toEqual(['deploy']);
    expect(rolesFor(['ai'])).toEqual([]);
    expect(rolesFor(['secrets', 'mcp'])).toEqual([]);
  });

  it('offers the repo host only where new projects can get their repos (VM-3101)', () => {
    const git = (migrated_from: From) => offeredRoles({ kinds: ['git', 'tracker'], migrated_from } as never);
    expect(git({ table: 'git_providers', key: 'lab' })).toEqual(['repo_host', 'issue_sources']);
    expect(git({ table: 'builtin', key: 'builtin' })).toEqual(['repo_host', 'issue_sources']);
    // A Forgejo or Bitbucket has no record and hosts them itself (VM-3178).
    expect(git(null)).toEqual(['repo_host', 'issue_sources']);
    expect(git({ table: 'config', key: 'x' })).toEqual(['issue_sources']);
  });

  it('a single role takes the name or is unset; a list role adds or drops it', () => {
    expect(nextRoleValue('registry', 'builtin', 'harbor', true)).toBe('harbor');
    expect(nextRoleValue('registry', 'harbor', 'harbor', false)).toBeNull();
    expect(nextRoleValue('notify', ['webpush'], 'ops', true)).toEqual(['webpush', 'ops']);
    expect(nextRoleValue('notify', ['webpush', 'ops'], 'ops', false)).toEqual(['webpush']);
    expect(nextRoleValue('issue_sources', undefined, 'jira', true)).toEqual(['jira']);
    expect(holds(['a', 'b'], 'b')).toBe(true);
    expect(holds('a', 'b')).toBe(false);
    expect(heldBy('registry', 'builtin', 'harbor')).toBe('builtin');
    expect(heldBy('registry', 'harbor', 'harbor')).toBeNull();
    expect(heldBy('notify', ['webpush'], 'ops')).toBeNull();
  });

  it('an unset single role is written as an explicit null, not a reset to the default', () => {
    expect(rolePatch('registry', null)).toEqual({ integrations: { roles: { registry: { $null: true } } } });
    expect(rolePatch('notify', ['ops'])).toEqual({ integrations: { roles: { notify: ['ops'] } } });
  });

  it('renders a switch per role, on where the global role names it', () => {
    const html = card(
      {
        name: 'gitea-lab',
        kinds: ['git', 'registry'],
        enabled: true,
        migrated_from: { table: 'git_providers', key: 'gitea-lab' },
      },
      { repo_host: 'gitea-lab', registry: 'builtin' },
    );
    expect(html).toContain('Default of every project');
    expect(html).toContain('Use for repos of new projects');
    expect(html).toContain('Use for project images');
    expect(html.match(/role="switch" aria-checked="true"/g)).toHaveLength(1);
    expect(html).toContain('Now: builtin; switching this on replaces it.');
  });

  it('a disabled integration cannot take a role, but one it holds can be cleared', () => {
    const off = card({ name: 'ops', kinds: ['notify'], enabled: false }, { notify: [] });
    expect(off).toMatch(/role="switch"[^>]*disabled=""/);
    expect(off).toContain('Enable it to use it for this.');
    const held = card({ name: 'ops', kinds: ['notify'], enabled: false }, { notify: ['ops'] });
    expect(held).not.toMatch(/role="switch"[^>]*disabled=""/);
  });

  it('renders nothing for a kind without roles', () => {
    expect(card({ name: 'claude-max', kinds: ['ai'], enabled: true }, {})).toBe('');
  });
});
