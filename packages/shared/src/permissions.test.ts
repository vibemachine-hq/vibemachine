// Permissions foundation (task VM-897, part of VM-864): catalog, shipped defaults, layer precedence, presets.
import { describe, expect, it } from 'vitest';
import { applyMergePatch, validateConfigOverrides } from './config/index.js';
import {
  CAPABILITIES,
  capability,
  PERMISSION_PRESETS,
  PERMISSION_ROLES,
  PermissionRoleDoc,
  effectivePermissions,
  permissionRoleOf,
  chatRightsNote,
  presetDoc,
  replaceRoleDocPatch,
  resolvePermission,
  RunPermissionsStamp,
  type PermissionRoleDoc as Doc,
} from './permissions.js';

const value = (layers: Parameters<typeof resolvePermission>[0], role: (typeof PERMISSION_ROLES)[number], id: string) =>
  resolvePermission(layers, role, id).value;

describe('capability catalog', () => {
  it('ids are unique group.action pairs with a label and a default for every role', () => {
    expect(new Set(CAPABILITIES.map((c) => c.id)).size).toBe(CAPABILITIES.length);
    for (const c of CAPABILITIES) {
      expect(c.id).toBe(`${c.group}.${c.action}`);
      expect(c.id).toMatch(/^[a-z_]+\.[a-z_]+$/);
      expect(c.label.length, c.id).toBeGreaterThanOrEqual(10);
      expect(Object.keys(c.defaults).sort()).toEqual([...PERMISSION_ROLES].sort());
    }
  });

  it('shipped defaults are today’s rights (VM-803 §2.2)', () => {
    const d = (role: (typeof PERMISSION_ROLES)[number], id: string) => value({}, role, id);
    // Runs: no cancel of any task, no run monitor/jobs, no entity history; controllers do.
    for (const id of ['tasks.cancel', 'runs.inspect', 'activity.history']) {
      expect(d('dev', id), id).toBe('deny');
      expect(d('merge', id), id).toBe('deny');
      expect(d('project_controller', id), id).toBe('allow');
    }
    // VM-880: every role files tasks one by one and in bulk (runs: create ops only, checked by the service).
    for (const role of PERMISSION_ROLES) {
      for (const id of ['tasks.create', 'tasks.create_bulk']) expect(d(role, id), `${role} ${id}`).toBe('allow');
    }
    // VM-883, VM-1773: every role reads every run of its project (and its jobs), searches its project and
    // reads its activity; chat runs read the project inbox (research and design runs did until VM-1890: dev runs).
    for (const role of PERMISSION_ROLES) {
      for (const id of ['runs.read', 'runs.read_own', 'activity.search', 'activity.read']) {
        expect(d(role, id), `${role} ${id}`).toBe('allow');
      }
    }
    for (const role of ['chat', 'workshop_chat'] as const) {
      expect(d(role, 'inbox.read_project'), role).toBe('allow');
    }
    for (const role of ['dev', 'test', 'parallel_test', 'merge'] as const) {
      expect(d(role, 'inbox.read_project'), role).toBe('deny');
    }
    // Notes on any task of the project: every role (VM-879, SPEC §12.1).
    for (const role of PERMISSION_ROLES) expect(d(role, 'tasks.note'), role).toBe('allow');
    // Giving back an own in-progress task: every role (VM-885).
    for (const role of PERMISSION_ROLES) expect(d(role, 'tasks.release'), role).toBe('allow');
    // Verify/reject only for test runs (and controllers); review/block own for every non-test run.
    expect(d('test', 'tasks.verify')).toBe('allow');
    expect(d('parallel_test', 'tasks.verify')).toBe('allow');
    expect(d('dev', 'tasks.verify')).toBe('deny');
    expect(d('dev', 'tasks.review')).toBe('allow');
    expect(d('test', 'tasks.review')).toBe('deny');
    // Git for every run type on its own branch; never main or force.
    for (const role of PERMISSION_ROLES) {
      expect(d(role, 'git.push_own'), role).toBe('allow');
      expect(d(role, 'git.push_other'), role).toBe('deny');
      expect(d(role, 'git.force'), role).toBe('deny');
    }
    // Owner-only for every role: secrets, tokens, danger switches, gates, approvals, host exec, node switches.
    const ownerOnly = [
      'secrets.read_value',
      'secrets.write',
      'tokens.manage',
      'safety.danger_switches',
      'safety.gates_edit',
      'safety.gate_approve',
      'inbox.approve',
      'inbox.secret_answer',
      'nodes.host_exec',
      'nodes.update',
      'accounts.edit',
    ];
    for (const id of ownerOnly) {
      for (const role of PERMISSION_ROLES) expect(d(role, id), `${role} ${id}`).toBe('deny');
      expect(CAPABILITIES.find((c) => c.id === id)!.danger, id).toBe(true);
    }
    // The global controller's standing rights.
    expect(d('global_controller', 'projects.read_other')).toBe('allow');
    expect(d('project_controller', 'projects.read_other')).toBe('deny');
    expect(d('global_controller', 'config.write_security')).toBe('allow');
    expect(d('global_controller', 'nodes.exec')).toBe('allow');
    expect(d('project_controller', 'nodes.exec')).toBe('deny');
  });
});

describe('resolvePermission', () => {
  it('project beats global beats the default; inside a layer exact beats group beats *', () => {
    const global = { dev: { tasks: { cancel: 'allow', '*': 'ask' }, '*': 'deny' } as Doc };
    expect(resolvePermission({ global }, 'dev', 'tasks.cancel')).toMatchObject({
      value: 'allow',
      source: 'global',
      key: 'tasks.cancel',
      default: 'deny',
    });
    expect(resolvePermission({ global }, 'dev', 'tasks.read')).toMatchObject({ value: 'ask', key: 'tasks.*' });
    expect(resolvePermission({ global }, 'dev', 'memory.read')).toMatchObject({ value: 'deny', key: '*' });
    // Other roles are untouched.
    expect(resolvePermission({ global }, 'test', 'memory.read')).toMatchObject({ value: 'allow', source: 'default' });
    // A project's wildcard beats the global exact key: the project widens or narrows for its runs.
    const project = { dev: { '*': 'allow' } as Doc };
    expect(resolvePermission({ global, project }, 'dev', 'tasks.cancel')).toMatchObject({
      value: 'allow',
      source: 'project',
      key: '*',
    });
    expect(value({ global, project: { dev: { git: { force: 'ask' } } } }, 'dev', 'git.force')).toBe('ask');
    expect(value({ global, project: { dev: { git: { force: 'ask' } } } }, 'dev', 'memory.read')).toBe('deny');
    expect(() => resolvePermission({}, 'dev', 'tasks.fly')).toThrow('unknown capability');
    expect(effectivePermissions({}, 'chat')).toHaveLength(CAPABILITIES.length);
  });
});

describe('presets', () => {
  it('full allows everything; default clears; no-git-push denies every push', () => {
    const full = { project: { dev: presetDoc('full', 'dev')! } };
    // Everything but the owner-only capabilities, which no layer changes (VM-1928).
    for (const e of effectivePermissions(full, 'dev')) {
      expect(e.value, e.capability).toBe(capability(e.capability)!.ownerOnly ? e.default : 'allow');
    }
    expect(value(full, 'dev', 'tokens.manage')).toBe('deny');
    expect(presetDoc('default', 'dev')).toBeNull();
    const noPush = { global: { merge: presetDoc('no-git-push', 'merge')! } };
    expect(value(noPush, 'merge', 'git.push_own')).toBe('deny');
    expect(value(noPush, 'merge', 'git.fetch')).toBe('allow');
    expect(value(noPush, 'merge', 'tasks.start')).toBe('allow');
  });

  it('read-only keeps only reads the role has by default (it never widens)', () => {
    for (const role of PERMISSION_ROLES) {
      const layers = { global: { [role]: presetDoc('read-only', role)! } };
      for (const e of effectivePermissions(layers, role)) {
        const cap = CAPABILITIES.find((c) => c.id === e.capability)!;
        const want = cap.ownerOnly ? e.default : cap.read && e.default === 'allow' ? 'allow' : 'deny';
        expect(e.value, `${role} ${e.capability}`).toBe(want);
      }
    }
    expect(value({ global: { dev: presetDoc('read-only', 'dev')! } }, 'dev', 'runs.inspect')).toBe('deny');
    expect(value({ global: { dev: presetDoc('read-only', 'dev')! } }, 'dev', 'tasks.read')).toBe('allow');
  });

  it('every preset document is valid config, and its replace patch turns any layer document into it', () => {
    const current: Doc = { '*': 'ask', tasks: { note: 'allow', edit: 'deny' }, git: { force: 'allow' } };
    for (const preset of PERMISSION_PRESETS) {
      for (const role of ['dev', 'global_controller'] as const) {
        const doc = presetDoc(preset, role);
        if (doc) expect(PermissionRoleDoc.safeParse(doc).success, preset).toBe(true);
        const layer = { permissions: { [role]: current, test: { '*': 'deny' } } };
        const after = applyMergePatch(layer, replaceRoleDocPatch(current, role, doc)) as {
          permissions: Record<string, unknown>;
        };
        expect(after.permissions[role], `${preset} ${role}`).toEqual(doc ?? undefined);
        expect(after.permissions.test).toEqual({ '*': 'deny' });
        expect(validateConfigOverrides(after).ok, `${preset} ${role}`).toBe(true);
      }
    }
  });
});

describe('the permissions config key', () => {
  it('validates roles, groups, capabilities and values', () => {
    expect(validateConfigOverrides({ permissions: { dev: { tasks: { note: 'allow' } } } }).ok).toBe(true);
    expect(validateConfigOverrides({ permissions: { dev: { '*': 'ask', git: { '*': 'deny' } } } }).ok).toBe(true);
    const bad = (doc: unknown) => {
      const v = validateConfigOverrides({ permissions: doc });
      return v.ok ? [] : v.errors.map((e) => `${e.path}: ${e.message}`);
    };
    expect(bad({ intern: { '*': 'allow' } })).toEqual(['permissions.intern: unknown key']);
    expect(bad({ dev: { tasks: { fly: 'allow' } } })[0]).toMatch(/^permissions\.dev\.tasks\.fly: unknown capability/);
    expect(bad({ dev: { rockets: { '*': 'allow' } } })[0]).toMatch(/unknown capability group/);
    expect(bad({ dev: { tasks: 'allow' } })[0]).toMatch(/expected an object/);
    expect(bad({ dev: { tasks: { note: 'maybe' } } }).length).toBeGreaterThan(0);
  });

  it('maps principals to roles', () => {
    expect(permissionRoleOf({ kind: 'controller', global: true })).toBe('global_controller');
    expect(permissionRoleOf({ kind: 'controller' })).toBe('project_controller');
    expect(permissionRoleOf({ kind: 'run', mode: 'test', parallelTest: true })).toBe('parallel_test');
    expect(permissionRoleOf({ kind: 'run', mode: 'chat', workshop: true })).toBe('workshop_chat');
    expect(permissionRoleOf({ kind: 'run', mode: 'dev' })).toBe('dev');
    expect(permissionRoleOf({ kind: 'run', mode: 'controller' })).toBeNull();
  });

  it('research and design are no roles: runs recorded in those modes and their stamps read as dev (VM-1890)', () => {
    expect(PERMISSION_ROLES).not.toContain('research');
    expect(PERMISSION_ROLES).not.toContain('design');
    expect(permissionRoleOf({ kind: 'run', mode: 'research' })).toBe('dev');
    expect(permissionRoleOf({ kind: 'run', mode: 'design' })).toBe('dev');
    const stamp = { at: '2026-12-01T00:00:00Z', global: null, project: null, until: { global: null, project: null } };
    expect(RunPermissionsStamp.parse({ ...stamp, role: 'design' }).role).toBe('dev');
    expect(RunPermissionsStamp.parse({ ...stamp, role: 'merge' }).role).toBe('merge');
    expect(RunPermissionsStamp.safeParse({ ...stamp, role: 'intern' }).success).toBe(false);
  });

  it("a chat start says which rights it has; in the Controller's project not the controller's (VM-893)", () => {
    expect(chatRightsNote(false)).toMatch(/^Chat rights in this project only/);
    expect(chatRightsNote(true)).toMatch(/not the Controller's: no other projects, node images/);
  });
});
