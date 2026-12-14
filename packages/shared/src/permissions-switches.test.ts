// What a danger switch widens for controllers (VM-1927): view only.
import { describe, expect, it } from 'vitest';
import { switchWidening } from './permissions-catalog.js';

const on = (
  name: 'allow_approvals' | 'allow_security_changes' | 'allow_all' | 'danger_mode',
  until: string | null = null,
) => ({
  name,
  until,
});

describe('switchWidening (VM-1927)', () => {
  it('controllers only, values not allowed yet, the narrowest switch first', () => {
    const all = [on('allow_all', 'T1'), on('allow_approvals', 'T2')];
    expect(switchWidening('project_controller', 'inbox.approve', 'deny', all)).toEqual({
      switch: 'allow_approvals',
      until: 'T2',
    });
    expect(switchWidening('project_controller', 'tasks.delete', 'deny', all)).toEqual({
      switch: 'allow_all',
      until: 'T1',
    });
    expect(switchWidening('project_controller', 'tasks.delete', 'allow', all)).toBeNull();
    expect(switchWidening('dev', 'tasks.delete', 'deny', all)).toBeNull();
  });

  it('never-lists: allow_all keeps tokens, secrets and approvals; danger mode is the global controller’s', () => {
    expect(switchWidening('project_controller', 'tokens.manage', 'deny', [on('allow_all')])).toBeNull();
    expect(switchWidening('project_controller', 'inbox.approve', 'deny', [on('allow_all')])).toBeNull();
    expect(
      switchWidening('project_controller', 'config.write_security', 'deny', [on('allow_security_changes')]),
    ).toEqual({
      switch: 'allow_security_changes',
      until: null,
    });
    expect(switchWidening('project_controller', 'nodes.host_exec', 'deny', [on('danger_mode')])).toBeNull();
    expect(switchWidening('global_controller', 'nodes.host_exec', 'deny', [on('danger_mode')])).toEqual({
      switch: 'danger_mode',
      until: null,
    });
    expect(switchWidening('global_controller', 'tokens.manage', 'deny', [on('danger_mode')])).toBeNull();
    expect(switchWidening('global_controller', 'tasks.delete', 'deny', [])).toBeNull();
  });
});
