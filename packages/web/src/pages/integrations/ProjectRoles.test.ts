// Project roles helpers (task VM-1039).
import { describe, expect, it } from 'vitest';
import { candidates, namesOf, SOURCE_LABEL, stagesOverride, tabPathOf } from './ProjectRoles.js';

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
});
