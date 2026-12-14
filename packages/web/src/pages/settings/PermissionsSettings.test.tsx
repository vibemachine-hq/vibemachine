// Settings › Permissions: roles × capabilities matrix, project overrides, diff from defaults (task VM-901).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { effectivePermissions, PERMISSION_ROLES, ROLE_LABELS, type PermissionsDoc } from '@vibem/shared/light';
import type { ConfigDocument, PermissionsView, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { pendingPatch, permissionsKey, PermissionsSettings, sourceText } from './PermissionsSettings.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;

/** The master's view for these layers (same resolver as GET /permissions). */
function viewOf(global: PermissionsDoc, proj: PermissionsDoc | null): PermissionsView {
  const layers = { global, project: proj };
  return {
    project_id: proj ? 'P1' : null,
    roles: PERMISSION_ROLES.map((role) => {
      const entries = effectivePermissions(layers, role).map((e) => ({
        capability: e.capability,
        group: e.capability.split('.')[0]!,
        label: e.capability,
        danger: e.capability === 'secrets.read_value',
        value: e.value,
        source: e.source,
        key: e.key,
        default: e.default,
      }));
      return { role, label: ROLE_LABELS[role], changed: entries.filter((e) => e.value !== e.default).length, entries };
    }),
  } as PermissionsView;
}

function render(
  p: Project | null,
  global: PermissionsDoc,
  proj: PermissionsDoc | null,
  tweak: (v: PermissionsView) => PermissionsView = (v) => v,
) {
  const c = new QueryClient();
  c.setQueryData(permissionsKey(null), tweak(viewOf(global, null)));
  if (p) c.setQueryData(permissionsKey(p.id), viewOf(global, proj));
  const doc = { layer: p ? 'project' : 'global', data: { permissions: p ? proj : global }, version: 4 };
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>
        <PermissionsSettings project={p} doc={doc as unknown as ConfigDocument} configKey={['config']} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('PermissionsSettings (task VM-901)', () => {
  it('global: a matrix of every role and capability, the danger warning, owner-only, presets', () => {
    const html = render(null, { dev: { tasks: { cancel: 'allow' } } }, null);
    expect(html).toContain('owner-only');
    expect(html).toContain('prompt-injected');
    expect(html).toContain('Apply preset…');
    for (const r of ['Dev', 'Par. test', 'Global ctrl.']) expect(html).toContain(`>${r}<`);
    // One select per role × capability, named for screen readers.
    expect(html).toContain('aria-label="Dev runs: tasks.cancel"');
    expect(html).toContain('aria-label="Controller: system.manage"');
    // The role column counts its changes; the changed cell is set here and can go back to inherit.
    expect(html).toContain('1 changed');
    expect(html).toContain('inherit (deny)');
    expect(html).not.toContain('set globally');
    // Capabilities no API check decides say why (VM-917).
    expect(html).toContain('not checked by the API: no API returns a secret value');
  });

  it('project: marks cells set in the project and set globally; inherit shows the global value', () => {
    const html = render(project, { dev: { tasks: { cancel: 'allow' } } }, { dev: { tasks: { cancel: 'deny' } } });
    expect(html).toContain('Permissions of this project');
    expect(html).toContain('title="Set in this project"');
    expect(html).toContain('set globally');
    // The project's deny over the global allow: back to inherit gives the global value.
    expect(html).toContain('inherit (allow)');
  });

  it('pending cells become one merge patch; a value drops an old expiry, inherit removes both', () => {
    const pending = new Map<string, 'allow' | 'deny' | 'ask' | null>([
      ['dev tasks.cancel', 'allow'],
      ['dev secrets.read_value', 'allow'],
      ['merge git.push_own', null],
    ]);
    expect(pendingPatch(pending, new Map([['dev secrets.read_value', '2026-12-07T10:00:00.000Z']]))).toEqual({
      permissions: {
        dev: { tasks: { cancel: 'allow' }, secrets: { read_value: 'allow' } },
        merge: { git: { push_own: null } },
      },
      permissions_until: {
        dev: { 'tasks.cancel': null, 'secrets.read_value': '2026-12-07T10:00:00.000Z' },
        merge: { 'git.push_own': null },
      },
    });
  });
});

describe('switch sources (VM-1927)', () => {
  it('a cell a danger switch allows carries the switch mark and names it with its expiry', () => {
    const until = '2026-12-14T09:00:00.000Z';
    const html = render(null, {}, null, (v) => ({
      ...v,
      roles: v.roles.map((r) =>
        r.role !== 'project_controller'
          ? r
          : {
              ...r,
              entries: r.entries.map((e) =>
                e.capability === 'inbox.approve' ? { ...e, switch: { name: 'allow_approvals' as const, until } } : e,
              ),
            },
      ),
    }));
    expect(html).toContain('allowed while a danger switch is on');
    expect(html.match(/data-testid="switch-mark"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-label="allowed while the danger switch Allow approvals is on until [^"]+"/);
    expect(sourceText({ source: 'global', key: 'inbox.*', switch: { name: 'allow_all', until: null } })).toBe(
      'global · inbox.*; allowed while the danger switch Allow all is on',
    );
    expect(sourceText({ source: 'default', key: null })).toBe('shipped default');
  });
});
