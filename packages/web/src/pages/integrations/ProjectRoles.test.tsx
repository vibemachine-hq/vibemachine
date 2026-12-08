// Project roles helpers (task VM-1039) and the role row while saving (VM-1089).
import type { ProjectIntegrationRole } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { allLabel, candidates, namesOf, RoleRow, SOURCE_LABEL, stagesOverride, tabPathOf } from './ProjectRoles.js';

const notify: ProjectIntegrationRole = {
  role: 'notify',
  kind: 'notify',
  multiple: true,
  value: ['webpush'],
  source: 'global',
  effective: [],
  warnings: [],
};
const repoHost: ProjectIntegrationRole = { ...notify, role: 'repo_host', kind: 'git', multiple: false, value: null };
const editing = (saving: boolean): ConfigEditing => ({
  pending: new Map(),
  selected: null,
  select: () => undefined,
  edit: () => undefined,
  undo: () => undefined,
  discard: () => undefined,
  submit: () => undefined,
  saving,
  error: null,
  invalid: false,
  fieldErrors: new Map(),
});
const row = (role: ProjectIntegrationRole, options: string[], saving: boolean) =>
  renderToString(
    <StaticRouter location="/">
      <ul>
        <RoleRow role={role} options={options} rows={[]} editing={editing(saving)} />
      </ul>
    </StaticRouter>,
  );

describe('project roles (VM-1039)', () => {
  it('picking the inherited value still stages a project override; re-picking the stored one does not', () => {
    // notify inherits ['webpush'] from the global role the legacy sync pins: checking webpush pins it here.
    expect(stagesOverride({ source: 'global', value: ['webpush'] }, ['webpush'])).toBe(true);
    expect(stagesOverride({ source: 'default', value: [] }, ['webpush'])).toBe(true);
    expect(stagesOverride(undefined, 'gitea-lab')).toBe(true);
    expect(stagesOverride({ source: 'project', value: ['webpush'] }, ['webpush'])).toBe(false);
    expect(stagesOverride({ source: 'project', value: ['webpush'] }, ['webpush', 'ntfy'])).toBe(true);
  });

  it('candidates: the kind, enabled and allowed for the project, by name', () => {
    const all = [
      { name: 'zeta', kinds: ['git' as const], enabled: true, allowed_projects: [] },
      { name: 'alpha', kinds: ['git' as const, 'registry' as const], enabled: true, allowed_projects: ['P1'] },
      { name: 'off', kinds: ['git' as const], enabled: false, allowed_projects: [] },
      { name: 'elsewhere', kinds: ['git' as const], enabled: true, allowed_projects: ['P2'] },
      { name: 'reg', kinds: ['registry' as const], enabled: true, allowed_projects: [] },
    ];
    expect(candidates({ kind: 'git' }, all, 'P1')).toEqual(['alpha', 'zeta']);
    expect(candidates({ kind: 'registry' }, all, 'P3')).toEqual(['reg']);
  });

  it('names of a value, tabs of kinds, source labels', () => {
    expect(namesOf('a')).toEqual(['a']);
    expect(namesOf(['a', 1, 'b'])).toEqual(['a', 'b']);
    expect(namesOf(null)).toEqual([]);
    expect(namesOf('')).toEqual([]);
    expect(tabPathOf('notify')).toBe('notifications');
    expect(tabPathOf('tracker')).toBe('trackers');
    expect(SOURCE_LABEL.default).toBe('platform default');
  });

  it('the pickers are disabled while the page saves, so a click cannot undo the edit being sent (VM-1089)', () => {
    const idle = row(notify, ['webpush', 'ntfy'], false);
    expect(idle).not.toContain('disabled');
    expect(idle).toContain('Use the default');
    const saving = row(notify, ['webpush', 'ntfy'], true);
    expect(saving.match(/<input[^>]*disabled/g)).toHaveLength(3);
    expect(row(repoHost, ['gitea-lab'], true)).toMatch(/<select[^>]*disabled/);
    expect(row(repoHost, ['gitea-lab'], false)).not.toMatch(/<select[^>]*disabled/);
  });

  it('an empty ai role reads as every allowed account with their names, never none (VM-1255)', () => {
    const ai: ProjectIntegrationRole = {
      ...notify,
      role: 'ai',
      kind: 'ai',
      value: [],
      source: 'default',
      all: true,
      effective: [
        { id: '01M9AGPTGKM154GWDDGN5SEV01', name: 'claude-max', provider: 'claude' },
        { id: '01M9AGPTGKM154GWDDGN5SEV02', name: 'codex-pi', provider: 'codex' },
      ],
    };
    const html = row(ai, ['claude-max', 'codex-pi'], false);
    expect(html).toContain('every allowed account (2):');
    expect(html).toContain('claude-max');
    expect(html).not.toContain('>none<');
    expect(row({ ...ai, effective: [] }, [], false)).toContain('every allowed account (none allowed yet)');
    expect(allLabel({ effective: [] })).not.toBe('none');
    // Other empty roles still say none.
    expect(row({ ...notify, value: [] }, [], false)).toContain('>none<');
  });
});
