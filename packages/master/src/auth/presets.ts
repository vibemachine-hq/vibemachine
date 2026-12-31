/**
 * Danger switches as time-boxed permission presets (task VM-1928, SPEC §10 "Danger switches", §12 "Permissions").
 * Turning `allow_approvals`, `allow_security_changes` or `allow_all` on (owner password, `POST /config/danger`) sets
 * `permissions_presets.<switch>` to its auto-revert time and writes `allow` keys into the same layer's
 * `permissions.<controller role>` with that `permissions_until`; turning it off or its expiry removes them. Enforcement reads
 * only permissions: the route guard (an explicit allow opens a route past its scope), the inline owner checks
 * (`ownerOrPermitted`), the config service (security, gate, approval-channel and workflow keys) and the inbox service
 * (`inbox.approve`). `permissions_presets.<switch>` is the preset's marker (banner, `vibem config danger`, the rights
 * table's source; VM-1929 moved it out of `controllers.*`) and identifies the keys the preset wrote: same layer,
 * `allow`, expiry equal to the marker. Danger mode (`controllers.danger_mode`, global layer) is the `allow_all` preset
 * of the global controller for its window (VM-1929): its `danger_mode_until` marks those keys.
 *
 * What a preset grants:
 * - `allow_approvals`: answering approvals of gated actions (`inbox.approve`, `safety.gate_approve`);
 * - `allow_security_changes`: the security keys, gates and approval channels;
 * - `allow_all`: those, the workflow keys, the inline owner checks it opened (VM-290) and the capability of every
 *   owner-only route not on the never-list (`allowAllOpens`). A project controller gets only capabilities whose
 *   owner-only routes all name a project object in their path, so the route guard keeps it in its own project;
 * - `allow_all` + `allow_approvals` together: destructive calls without the owner's confirmation
 *   (`safety.skip_confirmations`).
 * Owner-only capabilities (`Capability.ownerOnly`, the never-list) are never written, and no layer opens them anyway.
 * A capability the layer already sets for the role (exact key, group wildcard or `*`) is left alone: the owner's own
 * value decides, as it did before any switch.
 */
import { isDeepStrictEqual } from 'node:util';
import {
  allowAllOpens,
  DANGER_SWITCHES,
  OLD_SWITCH_KEYS,
  capability as capabilityOf,
  resolvePermission,
  routes,
  type JsonObject,
  type PermissionEntry,
  type PermissionRoleDoc,
  type PermissionsDoc,
  type PermissionsUntilDoc,
  type RouteDef,
} from '@vibem/shared';
import { ROUTE_CAPABILITIES } from './permission-routes.js';

export const PRESET_SWITCHES = ['allow_approvals', 'allow_security_changes', 'allow_all'] as const;
export type PresetSwitch = (typeof PRESET_SWITCHES)[number];
export type ControllerRole = 'global_controller' | 'project_controller';

/** The longest a preset lasts (the request's limit): presets are always time-boxed. */
export const PRESET_MAX_MINUTES = 7 * 24 * 60;

/** Destructive calls without the owner's confirmation: `allow_all` and `allow_approvals` on together (VM-290). */
export const SKIP_CONFIRMATIONS = 'safety.skip_confirmations';

export function isPresetSwitch(sw: string): sw is PresetSwitch {
  return (PRESET_SWITCHES as readonly string[]).includes(sw);
}

/** Capabilities a preset opens through config keys or a service rule rather than a route. */
const KEY_CAPABILITIES: Record<PresetSwitch, readonly string[]> = {
  allow_approvals: ['inbox.approve', 'safety.gate_approve'],
  allow_security_changes: ['config.write_security', 'safety.gates_edit', 'safety.approval_channels'],
  allow_all: ['config.write_security', 'safety.gates_edit', 'safety.approval_channels', 'config.write_workflow'],
};

/**
 * Inline owner checks `allow_all` opened (VM-290, `ownerOrPermitted` / `controllerPermitted`): repo credentials and
 * remotes, forced run starts, deleting a project it did not create; for the global controller also global schedules
 * and projects created with credentials (a project controller never reaches those calls).
 */
const INLINE_CAPABILITIES: Record<ControllerRole, readonly string[]> = {
  global_controller: ['repos.edit', 'runs.start', 'projects.delete_own', 'schedules.edit', 'projects.create'],
  project_controller: ['repos.edit', 'runs.start', 'projects.delete_own'],
};

/** Path heads whose `:id` names a project object (`resolveTargets`): calls the route guard confines to a project. */
const PROJECT_HEADS = new Set([
  'projects',
  'tasks',
  'runs',
  'memory',
  'inbox',
  'confirmations',
  'jobs',
  'artifacts',
  'builds',
  'schedules',
  'pipelines',
  'pipeline-runs',
  'runbooks',
  'chat-requests',
  'controller-events',
  'diagnoses',
  'skills',
]);

/** Whether a route names a project object in its path, so a project-confined caller reaches only its own. */
export function namesProject(route: Pick<RouteDef, 'path'>): boolean {
  const [, head, param] = route.path.split('/');
  return param === ':id' && PROJECT_HEADS.has(head ?? '');
}

/** Whether the role's own scope lacks the route although the owner has it. */
function ownerOnlyFor(route: Pick<RouteDef, 'scopes'>, role: ControllerRole): boolean {
  const s = route.scopes as readonly string[];
  if (!s.includes('owner') || s.includes('controller')) return false;
  return role === 'project_controller' || !s.includes('global_controller');
}

const cache = new Map<string, ReadonlySet<string>>();

/**
 * The capabilities `allow_all` opens through routes for a role: those of owner-only routes (for the role) on no
 * never-list, a capability with any never-listed route left out; for a project controller only capabilities whose
 * owner-only routes all name a project object.
 */
function routeCapabilities(role: ControllerRole): ReadonlySet<string> {
  const k = `routes ${role}`;
  const hit = cache.get(k);
  if (hit) return hit;
  const ok = new Map<string, boolean>();
  for (const [op, cap] of Object.entries(ROUTE_CAPABILITIES)) {
    const route = (routes as Record<string, RouteDef | undefined>)[op];
    if (!route || !cap || !ownerOnlyFor(route, role)) continue;
    const fits = allowAllOpens(route) && (role === 'global_controller' || namesProject(route));
    ok.set(cap, (ok.get(cap) ?? true) && fits && !capabilityOf(cap)?.ownerOnly);
  }
  const out = new Set([...ok].filter(([, fits]) => fits).map(([cap]) => cap));
  cache.set(k, out);
  return out;
}

/** What a preset grants a controller role (the combination capability {@link SKIP_CONFIRMATIONS} aside). */
export function presetCapabilities(sw: PresetSwitch, role: ControllerRole): ReadonlySet<string> {
  const k = `${sw} ${role}`;
  const hit = cache.get(k);
  if (hit) return hit;
  const out = new Set<string>(KEY_CAPABILITIES[sw]);
  if (sw === 'allow_all') {
    for (const cap of INLINE_CAPABILITIES[role]) out.add(cap);
    for (const cap of routeCapabilities(role)) out.add(cap);
  }
  cache.set(k, out);
  return out;
}

/** The controller roles a layer's preset applies to: both on the global layer, a project's own controller there. */
export function presetRoles(layer: 'global' | 'project'): ControllerRole[] {
  return layer === 'global' ? ['project_controller', 'global_controller'] : ['project_controller'];
}

type LayerDoc = {
  controllers?: Record<string, unknown>;
  permissions_presets?: Partial<Record<PresetSwitch, string | null>>;
  permissions?: PermissionsDoc;
  permissions_until?: PermissionsUntilDoc;
};

/** Danger mode's window on a layer (VM-1929): its `danger_mode_until` while the switch is set, else null. */
function dangerModeUntil(doc: unknown): string | null {
  const c = (doc as LayerDoc | undefined)?.controllers ?? {};
  return c.danger_mode === true && typeof c.danger_mode_until === 'string' ? c.danger_mode_until : null;
}

/** The marker of a preset in a layer: its expiry, or null when it is not set. */
function markerOf(doc: unknown, sw: PresetSwitch): string | null {
  const until = (doc as LayerDoc | undefined)?.permissions_presets?.[sw];
  return typeof until === 'string' ? until : null;
}

/**
 * The presets a layer turns on now for a role: switch → its expiry (an expired marker counts as off). On the global
 * layer danger mode adds `allow_all` for the global controller until its own end (the later of the two, VM-1929).
 */
export function activePresets(
  doc: unknown,
  nowMs: number,
  opts: { layer?: 'global' | 'project'; role?: ControllerRole } = {},
): Map<PresetSwitch, string> {
  const out = new Map<PresetSwitch, string>();
  for (const sw of PRESET_SWITCHES) {
    const until = markerOf(doc, sw);
    if (until !== null && Date.parse(until) > nowMs) out.set(sw, until);
  }
  const mode = opts.layer !== 'project' && opts.role === 'global_controller' ? dangerModeUntil(doc) : null;
  if (mode !== null && Date.parse(mode) > nowMs) {
    const all = out.get('allow_all');
    if (!all || Date.parse(mode) > Date.parse(all)) out.set('allow_all', mode);
  }
  return out;
}

/** The expiries of every preset marker of a layer (danger mode's included), on or expired: keys with one are the presets'. */
function markerTimes(doc: unknown): Set<string> {
  const out = new Set<string>();
  for (const sw of PRESET_SWITCHES) {
    const until = markerOf(doc, sw);
    if (until !== null) out.add(until);
  }
  const mode = dangerModeUntil(doc);
  if (mode !== null) out.add(mode);
  return out;
}

const splitKey = (key: string): [string, string] => key.split('.', 2) as [string, string];

function getKey(doc: PermissionRoleDoc | undefined, key: string): unknown {
  const [group, action] = splitKey(key);
  const g = doc?.[group];
  return typeof g === 'object' && g !== null ? g[action] : undefined;
}

/** Removes the `allow` keys whose expiry is one of `owned` (what presets wrote) in place; how many went. */
function dropOwnedKeys(
  perms: Record<string, PermissionRoleDoc>,
  untils: Record<string, Record<string, string>>,
  owned: ReadonlySet<string>,
): number {
  let n = 0;
  for (const [role, keys] of Object.entries(untils)) {
    for (const [key, at] of Object.entries(keys)) {
      if (key === '*' || !owned.has(at) || getKey(perms[role], key) !== 'allow') continue;
      const [group, action] = splitKey(key);
      const g = perms[role]![group] as Record<string, unknown>;
      delete g[action];
      if (Object.keys(g).length === 0) delete perms[role]![group];
      if (Object.keys(perms[role]!).length === 0) delete perms[role];
      delete keys[key];
      if (Object.keys(keys).length === 0) delete untils[role];
      n++;
    }
  }
  return n;
}

/**
 * A config layer without its danger switches (VM-2026; SPEC §10, §17.14, §17.16.1: they never travel, they go
 * on only with the owner password): the preset markers (`permissions_presets`), the old `controllers.*` switches with
 * their `_until` (pre-VM-1929, which the startup sweep would turn into presets), danger mode and the permission keys
 * any of them wrote (an `allow` whose expiry is one of their times). Project export and import, save-as-template and
 * its apply and the settings archive use it. `dropped` names the switches that were on (for a note); `doc` is the
 * input itself when nothing changes.
 */
export function withoutDangerKeys(
  doc: JsonObject,
  nowMs = Date.now(),
): { doc: JsonObject; dropped: string[]; keys: number } {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const dropped: string[] = [];
  const owned = new Set<string>();
  let touched = false;
  const out: JsonObject = { ...doc };
  if ('permissions_presets' in out) {
    const presets = isObj(out.permissions_presets) ? out.permissions_presets : {};
    for (const [sw, until] of Object.entries(presets)) {
      if (typeof until !== 'string') continue;
      owned.add(until);
      if (Date.parse(until) > nowMs) dropped.push(`permissions_presets.${sw}`);
    }
    delete out.permissions_presets;
    touched = true;
  }
  if (isObj(out.controllers)) {
    const c = { ...out.controllers };
    let cut = false;
    for (const sw of DANGER_SWITCHES) {
      const untilKey = `${sw}_until`;
      if (!(sw in c) && !(untilKey in c)) continue;
      const until = c[untilKey];
      if (typeof until === 'string') owned.add(until);
      const on = c[sw] === true && (typeof until !== 'string' || Date.parse(until) > nowMs);
      if (on) dropped.push(`controllers.${sw}`);
      delete c[sw];
      delete c[untilKey];
      cut = true;
    }
    for (const k of [...OLD_SWITCH_KEYS, 'danger_mode_node']) {
      if (k in c) {
        delete c[k];
        cut = true;
      }
    }
    if (cut) {
      if (Object.keys(c).length) out.controllers = c as JsonObject;
      else delete out.controllers;
      touched = true;
    }
  }
  const perms = structuredClone((out.permissions ?? {}) as Record<string, PermissionRoleDoc>);
  const untils = structuredClone((out.permissions_until ?? {}) as Record<string, Record<string, string>>);
  const keys = owned.size && isObj(out.permissions_until) ? dropOwnedKeys(perms, untils, owned) : 0;
  if (keys) {
    if (Object.keys(perms).length) out.permissions = perms as JsonObject;
    else delete out.permissions;
    if (Object.keys(untils).length) out.permissions_until = untils as JsonObject;
    else delete out.permissions_until;
  }
  return { doc: touched || keys ? out : doc, dropped, keys };
}

/** The note for what `withoutDangerKeys` dropped, or null when no switch was on. */
export function dangerDroppedNote(dropped: readonly string[], what: string): string | null {
  return dropped.length
    ? `danger switches are not ${what}: ${dropped.join(', ')} (turn them on with the owner password)`
    : null;
}

/**
 * The layer document `next` with its preset keys made to match the presets its markers turn on now (VM-1928): keys
 * the presets of `before` or `next` wrote are removed, then every capability of the active presets is written as
 * `allow` until the latest expiry of the presets that grant it (the combination capability until the earlier one),
 * except where the layer itself already says something for the role. Returns `next` itself when nothing changes.
 */
export function syncPresetKeys(
  before: JsonObject,
  next: JsonObject,
  layer: 'global' | 'project',
  nowMs: number,
): JsonObject {
  const owned = new Set([...markerTimes(before), ...markerTimes(next)]);
  const doc = next as LayerDoc;
  const perms = structuredClone(doc.permissions ?? {}) as Record<string, PermissionRoleDoc>;
  const untils = structuredClone(doc.permissions_until ?? {}) as Record<string, Record<string, string>>;
  // 1. Remove what a preset wrote (allow + an expiry equal to a marker's).
  let changed = dropOwnedKeys(perms, untils, owned) > 0;
  // 2. Write what the active presets grant.
  for (const role of presetRoles(layer)) {
    const active = activePresets(next, nowMs, { layer, role });
    const want = new Map<string, string>();
    for (const [sw, until] of active) {
      for (const cap of presetCapabilities(sw, role)) {
        const was = want.get(cap);
        if (!was || Date.parse(until) > Date.parse(was)) want.set(cap, until);
      }
    }
    const all = active.get('allow_all');
    const approvals = active.get('allow_approvals');
    if (all && approvals) want.set(SKIP_CONFIRMATIONS, Date.parse(all) < Date.parse(approvals) ? all : approvals);
    for (const [cap, until] of want) {
      // The layer's own value for the role decides (an unexpired key of it: exact, group wildcard or `*`).
      const own = resolvePermission(
        { global: { [role]: perms[role] }, until: { global: { [role]: untils[role] } }, now: nowMs },
        role,
        cap,
      );
      if (own.source !== 'default') continue;
      const [group, action] = splitKey(cap);
      const roleDoc = (perms[role] ??= {});
      const g = typeof roleDoc[group] === 'object' ? (roleDoc[group] as Record<string, string>) : {};
      roleDoc[group] = { ...g, [action]: 'allow' } as PermissionRoleDoc[string];
      (untils[role] ??= {})[cap] = until;
      changed = true;
    }
  }
  if (!changed) return next;
  if (isDeepStrictEqual(perms, doc.permissions ?? {}) && isDeepStrictEqual(untils, doc.permissions_until ?? {})) {
    return next;
  }
  const out: JsonObject = { ...next };
  if (Object.keys(perms).length) out.permissions = perms as JsonObject;
  else delete out.permissions;
  if (Object.keys(untils).length) out.permissions_until = untils as JsonObject;
  else delete out.permissions_until;
  return out;
}

/**
 * Whether a layer has a preset on whose keys were never written (a switch turned on before VM-1928, or migrated by
 * VM-1929): an active marker no `permissions_until` key carries the expiry of. The sweep then writes them once.
 */
export function presetKeysMissing(doc: unknown, nowMs: number, layer: 'global' | 'project' = 'global'): boolean {
  const untils = Object.values((doc as LayerDoc | undefined)?.permissions_until ?? {}).flatMap((k) =>
    Object.values(k ?? {}),
  );
  const active = presetRoles(layer).flatMap((role) => [...activePresets(doc, nowMs, { layer, role }).values()]);
  return active.some((until) => !untils.includes(until));
}

/**
 * The preset that wrote the key deciding `entry` (VM-1928), given the raw document of the entry's layer: an `allow`
 * whose expiry equals the marker of a preset that grants the capability (the narrowest first); null otherwise.
 */
export function presetOfEntry(entry: PermissionEntry, layerDoc: unknown): PresetSwitch | null {
  if (entry.source === 'default' || entry.value !== 'allow' || !entry.until) return null;
  if (entry.role !== 'global_controller' && entry.role !== 'project_controller') return null;
  const mode = entry.role === 'global_controller' ? dangerModeUntil(layerDoc) : null;
  const marked = (sw: PresetSwitch) =>
    markerOf(layerDoc, sw) === entry.until || (sw === 'allow_all' && mode !== null && mode === entry.until);
  if (entry.capability === SKIP_CONFIRMATIONS) {
    return marked('allow_all') || marked('allow_approvals') ? 'allow_all' : null;
  }
  for (const sw of PRESET_SWITCHES) {
    if (marked(sw) && presetCapabilities(sw, entry.role).has(entry.capability)) return sw;
  }
  return null;
}
