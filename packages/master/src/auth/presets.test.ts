import { CAPABILITIES, resolvePermission, routes, type JsonObject, type RouteDef } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ROUTE_CAPABILITIES } from './permission-routes.js';
import {
  namesProject,
  presetCapabilities,
  presetKeysMissing,
  presetOfEntry,
  SKIP_CONFIRMATIONS,
  syncPresetKeys,
} from './presets.js';

const NOW = Date.parse('2026-12-14T10:00:00.000Z');
const H1 = '2026-12-14T11:00:00.000Z';
const H2 = '2026-12-14T12:00:00.000Z';

const on = (sw: string, until: string) => ({ [sw]: until });
type Doc = {
  permissions?: Record<string, Record<string, Record<string, string>>>;
  permissions_until?: Record<string, Record<string, string>>;
};
const perm = (doc: JsonObject, role: string, cap: string) => {
  const [g, a] = cap.split('.') as [string, string];
  return (doc as Doc).permissions?.[role]?.[g]?.[a];
};
const until = (doc: JsonObject, role: string, cap: string) => (doc as Doc).permissions_until?.[role]?.[cap];

describe('danger presets over permissions (VM-1928)', () => {
  it('turning a preset on writes allow until its expiry for both controllers of the global layer', () => {
    const next = syncPresetKeys({}, { permissions_presets: on('allow_approvals', H1) }, 'global', NOW);
    for (const role of ['global_controller', 'project_controller']) {
      expect(perm(next, role, 'inbox.approve')).toBe('allow');
      expect(until(next, role, 'inbox.approve')).toBe(H1);
    }
    expect((next as Doc).permissions?.dev).toBeUndefined();
  });

  it("a project layer's preset is its project controller's only", () => {
    const next = syncPresetKeys({}, { permissions_presets: on('allow_security_changes', H1) }, 'project', NOW);
    expect(Object.keys((next as Doc).permissions ?? {})).toEqual(['project_controller']);
    expect(perm(next, 'project_controller', 'config.write_security')).toBe('allow');
  });

  it("off removes the preset's keys and keeps the owner's own", () => {
    const before = syncPresetKeys(
      {},
      {
        permissions_presets: on('allow_approvals', H1),
        permissions: { dev: { tasks: { note: 'deny' } }, global_controller: { inbox: { approve: 'deny' } } },
      },
      'global',
      NOW,
    );
    // The owner's deny decides: the preset does not overwrite it.
    expect(perm(before, 'global_controller', 'inbox.approve')).toBe('deny');
    expect(perm(before, 'project_controller', 'inbox.approve')).toBe('allow');
    const off = { ...before, permissions_presets: {} };
    const next = syncPresetKeys(before, off, 'global', NOW);
    expect(next.permissions).toEqual({
      dev: { tasks: { note: 'deny' } },
      global_controller: { inbox: { approve: 'deny' } },
    });
    expect(next.permissions_until).toBeUndefined();
  });

  it('overlapping presets: a shared key lasts as long as the latest; turning one off keeps the other', () => {
    const both = syncPresetKeys(
      {},
      { permissions_presets: { ...on('allow_all', H1), ...on('allow_security_changes', H2) } },
      'global',
      NOW,
    );
    expect(until(both, 'project_controller', 'config.write_security')).toBe(H2);
    expect(until(both, 'project_controller', 'config.write_workflow')).toBe(H1);
    const next = syncPresetKeys(both, { ...both, permissions_presets: on('allow_all', H1) }, 'global', NOW);
    expect(until(next, 'project_controller', 'config.write_security')).toBe(H1);
    expect(perm(next, 'project_controller', 'config.write_workflow')).toBe('allow');
  });

  it('allow_all with allow_approvals adds skipping confirmations until the earlier expiry', () => {
    const all = syncPresetKeys({}, { permissions_presets: on('allow_all', H2) }, 'global', NOW);
    expect(perm(all, 'global_controller', SKIP_CONFIRMATIONS)).toBeUndefined();
    const both = syncPresetKeys(
      all,
      { ...all, permissions_presets: { ...on('allow_all', H2), ...on('allow_approvals', H1) } },
      'global',
      NOW,
    );
    expect(until(both, 'global_controller', SKIP_CONFIRMATIONS)).toBe(H1);
    const entry = resolvePermission(
      { global: (both as Doc).permissions as never, until: { global: (both as Doc).permissions_until }, now: NOW },
      'global_controller',
      SKIP_CONFIRMATIONS,
    );
    expect(presetOfEntry(entry, both)).toBe('allow_all');
  });

  it('an expired marker writes nothing; a patch that leaves the switches alone is returned as is', () => {
    const next = syncPresetKeys(
      {},
      { permissions_presets: on('allow_all', '2026-12-14T09:00:00.000Z') },
      'global',
      NOW,
    );
    expect(next.permissions).toBeUndefined();
    const same = { permissions_presets: on('allow_all', H1) };
    const synced = syncPresetKeys({}, same, 'global', NOW);
    expect(syncPresetKeys(synced, synced, 'global', NOW)).toBe(synced);
  });

  it('presetOfEntry names the preset only for its own keys', () => {
    const doc = syncPresetKeys({}, { permissions_presets: on('allow_approvals', H1) }, 'global', NOW);
    const layers = {
      global: (doc as Doc).permissions as never,
      until: { global: (doc as Doc).permissions_until },
      now: NOW,
    };
    expect(presetOfEntry(resolvePermission(layers, 'project_controller', 'inbox.approve'), doc)).toBe(
      'allow_approvals',
    );
    expect(presetOfEntry(resolvePermission(layers, 'project_controller', 'tasks.read'), doc)).toBeNull();
    // The owner's own allow with an expiry of its own is not the preset's.
    const own = { ...doc, permissions_until: { project_controller: { 'inbox.approve': H2 } } };
    const ownLayers = { ...layers, until: { global: own.permissions_until } };
    expect(presetOfEntry(resolvePermission(ownLayers, 'project_controller', 'inbox.approve'), own)).toBeNull();
  });

  it('no preset grants an owner-only capability; a project controller gets only project-confined route capabilities', () => {
    const ownerOnly = CAPABILITIES.filter((c) => c.ownerOnly).map((c) => c.id);
    for (const sw of ['allow_approvals', 'allow_security_changes', 'allow_all'] as const) {
      for (const role of ['global_controller', 'project_controller'] as const) {
        expect([...presetCapabilities(sw, role)].filter((c) => ownerOnly.includes(c))).toEqual([]);
      }
    }
    const pc = presetCapabilities('allow_all', 'project_controller');
    for (const [op, cap] of Object.entries(ROUTE_CAPABILITIES)) {
      const route = (routes as Record<string, RouteDef>)[op]!;
      const s = route.scopes as readonly string[];
      if (!pc.has(cap!) || s.includes('controller') || !s.includes('owner')) continue;
      expect(namesProject(route), `${op} (${cap})`).toBe(true);
    }
    expect(pc.has('config.write_global')).toBe(false);
    expect(presetCapabilities('allow_all', 'global_controller').has('config.write_global')).toBe(false); // standing
    expect(presetCapabilities('allow_all', 'global_controller').has('system.backups')).toBe(true);
  });

  it('danger mode is the allow_all preset of the global controller for its window, never a project controller (VM-1929)', () => {
    const mode = { controllers: { danger_mode: true, danger_mode_until: H1 } };
    const next = syncPresetKeys({}, mode, 'global', NOW);
    expect(perm(next, 'global_controller', 'config.write_workflow')).toBe('allow');
    expect(until(next, 'global_controller', 'config.write_workflow')).toBe(H1);
    expect(perm(next, 'project_controller', 'config.write_workflow')).toBeUndefined();
    expect(presetKeysMissing(mode, NOW, 'global')).toBe(true);
    expect(presetKeysMissing(next, NOW, 'global')).toBe(false);
    // Danger mode off removes its keys; the owner's own preset with a later end keeps the shared ones.
    const both = syncPresetKeys({}, { ...mode, permissions_presets: on('allow_all', H2) }, 'global', NOW);
    expect(until(both, 'global_controller', 'config.write_workflow')).toBe(H2);
    const off = syncPresetKeys(next, { ...next, controllers: {} }, 'global', NOW);
    expect(off.permissions).toBeUndefined();
  });
});
