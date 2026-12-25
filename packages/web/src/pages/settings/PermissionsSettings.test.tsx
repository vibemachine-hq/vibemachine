// Settings › Permissions: roles × capabilities matrix, project overrides, diff from defaults (task VM-901).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { effectivePermissions, PERMISSION_ROLES, ROLE_LABELS, type PermissionsDoc } from '@vibem/shared/light';
import type { ConfigDocument, PermissionsView, Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES } from '@vibem/shared/light';
import { CONFIG_DRAFT_PREFIX } from '../../ui/drafts.js';
import {
  openingMode,
  pendingAfterSave,
  pendingFromDraft,
  pendingPatch,
  pendingToDraft,
  permissionsDraftScope,
  permissionsKey,
  PermissionsSettings,
  SourcesTable,
} from './PermissionsSettings.js';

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

function render(p: Project | null, global: PermissionsDoc, proj: PermissionsDoc | null) {
  const c = new QueryClient();
  c.setQueryData(permissionsKey(null), viewOf(global, null));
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

/** The chosen option of the Show switcher. */
const shown = (html: string) => /<button[^>]*aria-checked="true"[^>]*>([^<]*)</.exec(html)?.[1];

describe('PermissionsSettings (task VM-901)', () => {
  it('global: a matrix of every role and capability, the danger warning, owner-only, presets', () => {
    const html = render(null, {}, null);
    expect(html).toContain('owner-only');
    expect(html).toContain('prompt-injected');
    expect(html).toContain('Apply preset…');
    for (const r of ['Dev', 'Par. test', 'Global ctrl.']) expect(html).toContain(`>${r}<`);
    // Nothing changed: every row, each cell plain text named for screen readers with its value, no select (VM-2881).
    expect(shown(html)).toBe('Matrix');
    expect(html).toMatch(/<button[^>]*aria-label="Dev runs: tasks\.cancel: deny"[^>]*>deny<\/button>/);
    expect(html).toContain('aria-label="Controller: system.manage: allow"');
    expect(html).not.toContain('<select aria-label="Dev runs: ');
    expect(html).not.toContain('○');
    // Capabilities no API check decides say why (VM-917).
    expect(html).toContain('not checked by the API: no API returns a secret value');
  });

  it('opens on what was changed, as selects that can go back to inherit (VM-2881)', () => {
    const html = render(null, { dev: { tasks: { cancel: 'allow' } } }, null);
    expect(shown(html)).toBe('Changed from default');
    expect(html).toContain('1 changed');
    expect(html).toContain('<select aria-label="Dev runs: tasks.cancel"');
    expect(html).toContain('inherit (deny)');
    expect(html).not.toContain('tasks.read');
    // A project opens on it for a value set globally too: it differs from the shipped default there.
    expect(shown(render(project, { dev: { tasks: { cancel: 'allow' } } }, {}))).toBe('Changed from default');
  });

  it('opens on every row while kept edits are unsaved: the diff would not show them (VM-2881)', () => {
    const view = viewOf({ dev: { tasks: { cancel: 'allow' } } }, null);
    expect(openingMode(view, 0)).toBe('changed');
    expect(openingMode(view, 1)).toBe('matrix');
    expect(openingMode(viewOf({}, null), 0)).toBe('matrix');
  });

  it('project: marks cells set in the project and set globally; inherit shows the global value', () => {
    const html = render(project, { dev: { tasks: { cancel: 'allow' } } }, { dev: { tasks: { cancel: 'deny' } } });
    expect(html).toContain('Permissions of this project');
    expect(html).toContain('title="Value from: this project"');
    expect(html).toContain('○</span> <!-- -->platform');
    // The project's deny over the global allow: back to inherit gives the global value.
    expect(html).toContain('inherit (allow)');
    // It equals the shipped default, but not what it would inherit: still a select among the plain cells.
    expect(shown(html)).toBe('Matrix');
    expect(html.match(/<select aria-label="[^"]+: [a-z_.]+"/g)).toEqual([
      '<select aria-label="Dev runs: tasks.cancel"',
    ]);
  });

  it('Sources: one table role × capability with value, source and expiry, danger switches included (VM-1927)', () => {
    const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const view = viewOf({ dev: { tasks: { cancel: 'allow' } } }, { dev: { git: { '*': 'deny' } } });
    const entries = new Map<string, PermissionsView['roles'][number]['entries'][number]>();
    for (const r of view.roles) for (const e of r.entries) entries.set(`${r.role} ${e.capability}`, e);
    entries.set('global_controller inbox.approve', {
      ...entries.get('global_controller inbox.approve')!,
      widened_by: { switch: 'allow_approvals', layer: 'global', until },
    });
    entries.set('dev nodes.host_exec', { ...entries.get('dev nodes.host_exec')!, until });
    const html = renderToString(<SourcesTable caps={CAPABILITIES} roles={PERMISSION_ROLES} entries={entries} />);
    // A column per role, a row per capability.
    for (const r of ['Dev', 'Par. test', 'Project ctrl.', 'Global ctrl.']) expect(html).toContain(`>${r}</th>`);
    const cell = (k: string) => {
      const at = html.indexOf(`data-cell="${k}"`);
      return html.slice(html.lastIndexOf('<td', at), html.indexOf('</td>', at));
    };
    expect(cell('dev tasks.read')).toMatch(/>allow<.*>built-in</);
    expect(cell('dev tasks.cancel')).toMatch(/>allow<.*>platform</);
    expect(cell('dev git.push_own')).toMatch(/>deny<.*>this project · git\.\*</);
    // A danger switch opens a controller capability: allow, the switch's name and its expiry.
    expect(cell('global_controller inbox.approve')).toMatch(/>allow<.*>allow approvals<.*⏱ in 2 h/);
    expect(cell('global_controller inbox.approve')).toContain('set by the danger preset allow approvals (global)');
    // A layer key's expiry.
    expect(cell('dev nodes.host_exec')).toContain('⏱ in 2 h');
    expect(cell('project_controller inbox.approve')).not.toContain('⏱');
    // One role (the phone): its full name heads the column.
    const one = renderToString(<SourcesTable caps={CAPABILITIES} roles={['dev']} entries={entries} />);
    expect(one).toContain('>Dev runs</th>');
  });

  it('the matrix marks a cell a danger switch opens', () => {
    const c = new QueryClient();
    const view = viewOf({}, null);
    const gc = view.roles.find((r) => r.role === 'global_controller')!;
    gc.entries = gc.entries.map((e) =>
      e.capability === 'inbox.approve'
        ? { ...e, widened_by: { switch: 'allow_all', layer: 'global', until: null } }
        : e,
    );
    c.setQueryData(permissionsKey(null), view);
    const html = renderToString(
      <MemoryRouter>
        <QueryClientProvider client={c}>
          <PermissionsSettings
            project={null}
            doc={{ layer: 'global', data: {}, version: 1 } as unknown as ConfigDocument}
            configKey={['config']}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html).toContain('aria-label="set by the danger preset allow all (global)"');
    expect(html).toContain('>Sources<');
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

describe('unsaved permission changes outlive the section (VM-2588)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens with the kept changes of its own layer only', () => {
    const draft = pendingToDraft(new Map([['dev tasks.cancel', 'allow']]))!;
    const kept: Record<string, string> = { [CONFIG_DRAFT_PREFIX + permissionsDraftScope(null)]: draft };
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => kept[k] ?? null });
    expect(render(null, {}, null)).toContain('1 unsaved permission change');
    expect(render(project, {}, {})).not.toContain('unsaved permission change');
  });

  it('keeps values and inherit; drops unknown cells and broken drafts', () => {
    const pending = new Map([
      ['dev tasks.cancel', 'deny' as const],
      ['test tasks.cancel', null],
    ]);
    expect(pendingFromDraft(pendingToDraft(pending))).toEqual(pending);
    expect(pendingToDraft(new Map())).toBeNull();
    for (const bad of [null, '{oops', '{}', '[1,["dev no.such","deny"],["nobody tasks.cancel","deny"]]'])
      expect(pendingFromDraft(bad).size).toBe(0);
    expect(pendingFromDraft('[["dev tasks.cancel","maybe"]]').size).toBe(0);
  });
});

describe('cells changed while a save runs (VM-2597)', () => {
  it('stay pending; the saved ones do not', () => {
    const sent = new Map([
      ['dev tasks.note', 'deny'],
      ['dev tasks.priority', 'deny'],
      ['dev memory.write', null],
    ] as const);
    const now = new Map([...sent, ['dev tasks.priority', 'allow'], ['test tasks.note', 'ask']] as const);
    expect([...pendingAfterSave(now, sent)]).toEqual([
      ['dev tasks.priority', 'allow'],
      ['test tasks.note', 'ask'],
    ]);
    expect(pendingAfterSave(sent, sent).size).toBe(0);
  });
});
