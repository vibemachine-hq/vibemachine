// vibem permissions show: one table role x capability with sources and expiries (VM-1927).
import type { PermissionsView } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { matrixLines } from './permissions.js';

const e = (capability: string, value: 'allow' | 'deny' | 'ask', extra: object = {}) => ({
  capability,
  group: capability.split('.')[0]!,
  label: capability,
  danger: false,
  value,
  source: 'default' as const,
  key: null,
  default: value,
  ...extra,
});

describe('matrixLines (VM-1927)', () => {
  it('a row per capability, a column per role, marks, then the sources with expiry and switch', () => {
    const view: PermissionsView = {
      project_id: 'p1',
      roles: [
        {
          role: 'dev',
          label: 'Dev runs',
          changed: 1,
          entries: [
            e('tasks.cancel', 'allow', {
              source: 'global',
              key: 'tasks.cancel',
              default: 'deny',
              until: '2026-12-14T12:00:00Z',
            }),
            e('inbox.approve', 'deny'),
          ],
        },
        {
          role: 'project_controller',
          label: 'Project controller',
          changed: 0,
          entries: [
            e('tasks.cancel', 'allow'),
            e('inbox.approve', 'deny', { switch: { name: 'allow_approvals', until: '2026-12-14T09:00:00Z' } }),
          ],
        },
      ],
    };
    const lines = matrixLines(view);
    expect(lines[0]).toMatch(/^capability\s+dev\s+pctl$/);
    expect(lines).toContainEqual(expect.stringMatching(/^tasks\.cancel\s+allow\*~\s+allow$/));
    expect(lines).toContainEqual(expect.stringMatching(/^inbox\.approve\s+-\s+-!~$/));
    expect(lines).toContain('  dev  tasks.cancel  allow  global tasks.cancel  until 2026-12-14T12:00:00Z');
    expect(lines).toContain(
      '  project_controller  inbox.approve  deny  default; allowed by switch allow_approvals until 2026-12-14T09:00:00Z',
    );
  });

  it('only defaults: says so', () => {
    const lines = matrixLines({
      project_id: null,
      roles: [{ role: 'dev', label: 'Dev runs', changed: 0, entries: [e('tasks.read', 'allow')] }],
    });
    expect(lines.at(-1)).toBe('every value is the shipped default');
  });
});
