/**
 * Enforcement of `permissions.<role>` (task VM-898, part of VM-864; SPEC §12 "Permissions"). Every run type and both
 * controllers get a role; the API resolves a capability for the caller (shipped default → global → project layer) and
 * the value decides:
 *
 * - a layer's explicit `allow` opens the capability even where the route's scope or a service rule would refuse it
 *   (the owner may grant anyone anything, up to everything);
 * - a layer's explicit `deny` (or `ask`, until VM-899 adds approval cards) refuses it even where the scope allows it;
 * - the shipped default keeps the existing check. The defaults equal today's rights — the route map test
 *   (`permission-routes.test.ts`) proves default ⇔ route scope for every mapped route, and the service tests prove it
 *   for the finer rules — so an upgrade changes nothing until the owner edits.
 *
 * The owner, nodes and join tokens are not governed. `permissions.*` itself stays a strict owner key (config service):
 * no grant here lets a run or controller widen any role's rights.
 */
import {
  allowAllOpens,
  capability as capabilityOf,
  dangerActive,
  dangerModeOpens,
  resolveConfig,
  routes,
  type Config,
  type ConfigOverrides,
  type DangerSwitch,
  type RouteDef,
  permissionRoleOf,
  resolvePermission,
  type PermissionEntry,
  type PermissionLayers,
  type PermissionRole,
  type PermissionsDoc,
  type PermissionsUntilDoc,
  type RunPermissionsStamp,
  workCycle,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { askApproved } from './ask-context.js';
import { HttpError } from '../errors.js';
import { projectConfigOf } from '../runs/side-modes.js';
import { ROUTE_CAPABILITIES } from './permission-routes.js';
import type { Grant } from './tokens.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/** Who is asking, as a role and the project whose layer applies (null = the global layer only). */
export interface PermissionSubject {
  role: PermissionRole;
  /** The caller's own project (runs, project controllers); null for the global controller. */
  project: string | null;
  /** A run's permissions as fixed at its start (VM-900): resolved from these instead of the live config. */
  snapshot?: RunPermissionsStamp;
}

export type PermissionRepos = Pick<Repositories, 'config' | 'projects' | 'runs'>;

export class PermissionService {
  constructor(private readonly repos: PermissionRepos) {}

  /** The role of a grant; null for the owner, nodes, join tokens and runs of an unknown mode. */
  subjectOf(grant: Grant | null | undefined): PermissionSubject | null {
    if (!grant) return null;
    if (grant.kind === 'controller') {
      return {
        role: permissionRoleOf({ kind: 'controller', global: grant.project === null })!,
        project: grant.project,
      };
    }
    if (grant.kind === 'run') return this.runSubject(grant.run, grant.project);
    return null;
  }

  /** The role behind an audit actor (`run:<id>`, `controller:global`, `controller:<project>`); null otherwise. */
  subjectOfActor(actor: string): PermissionSubject | null {
    const [kind, id] = actor.split(':', 2) as [string, string | undefined];
    if (kind === 'controller' && id === 'global') return { role: 'global_controller', project: null };
    if (kind === 'controller' && id && ULID.test(id)) return { role: 'project_controller', project: id };
    if (kind === 'run' && id && ULID.test(id)) {
      const run = this.repos.runs.get(id.toUpperCase());
      return run ? this.runSubject(run.id, run.project_id) : null;
    }
    return null;
  }

  private runSubject(runId: string, projectId: string): PermissionSubject | null {
    const run = this.repos.runs.get(runId);
    if (!run) return null;
    // Fixed at dispatch (VM-900): the role and the layers of then.
    const snapshot = run.stamps.permissions;
    if (snapshot) return { role: snapshot.role, project: projectId, snapshot };
    let parallelTest = false;
    if (run.mode === 'test') {
      try {
        parallelTest = workCycle(projectConfigOf(this.repos, projectId)).testSessions > 1;
      } catch {
        parallelTest = false;
      }
    }
    const workshop = this.repos.projects.get(projectId)?.kind === 'workshop';
    const role = permissionRoleOf({ kind: 'run', mode: run.mode, parallelTest, workshop });
    return role ? { role, project: projectId } : null;
  }

  /**
   * The effective entry of `capability` for a subject. `targetProject` supplies the project layer when the subject has
   * no project of its own (the global controller acting on a project).
   */
  resolve(subject: PermissionSubject, capability: string, targetProject?: string | null): PermissionEntry {
    return resolvePermission(this.layers(subject, targetProject), subject.role, capability);
  }

  /** The permission layers a subject resolves against: its run's snapshot, else the live global and project layers. */
  layers(subject: PermissionSubject, targetProject?: string | null): PermissionLayers {
    const s = subject.snapshot;
    if (s) {
      return {
        global: s.global ? { [s.role]: s.global } : undefined,
        project: s.project ? { [s.role]: s.project } : undefined,
        until: {
          global: s.until.global ? { [s.role]: s.until.global } : undefined,
          project: s.until.project ? { [s.role]: s.until.project } : undefined,
        },
      };
    }
    return liveLayers(this.repos, subject.project ?? targetProject ?? null);
  }

  /**
   * What a run's permissions are fixed to at dispatch (VM-900; `Run.stamps.permissions`): its role and that role's
   * documents and expiries of the global and project layers now. Null for modes without a role (controllers act
   * with their controller token and stay live).
   */
  snapshotFor(runId: string, nowIso: string): RunPermissionsStamp | null {
    const run = this.repos.runs.get(runId);
    if (!run) return null;
    const subject = this.runSubject(run.id, run.project_id);
    if (!subject) return null;
    const live = liveLayers(this.repos, run.project_id);
    const role = subject.role;
    return {
      role,
      at: nowIso,
      global: live.global?.[role] ?? null,
      project: live.project?.[role] ?? null,
      until: { global: live.until?.global?.[role] ?? null, project: live.until?.project?.[role] ?? null },
    };
  }

  /**
   * An explicit decision of a config layer: true = allowed, false = denied (or `ask`), undefined = the shipped default
   * (the caller keeps its existing check, which equals the default). Null subjects (owner, nodes) are undefined.
   */
  override(
    subject: PermissionSubject | null,
    capability: string,
    targetProject?: string | null,
  ): { allowed: boolean; entry: PermissionEntry } | undefined {
    if (!subject) return undefined;
    const entry = this.resolve(subject, capability, targetProject);
    if (entry.source === 'default') return undefined;
    return { allowed: entry.value === 'allow', entry };
  }

  /**
   * A layer's explicit decision with `ask` resolved (VM-899): true = allowed (or asked and approved for this call),
   * false = denied, undefined = the shipped default; an unapproved `ask` throws {@link AskRequired}.
   */
  decide(subject: PermissionSubject | null, capability: string, targetProject?: string | null): boolean | undefined {
    const hit = this.override(subject, capability, targetProject);
    if (!hit) return undefined;
    if (hit.entry.value === 'ask') {
      if (askApproved()) return true;
      throw new AskRequired(hit.entry);
    }
    return hit.allowed;
  }

  /**
   * `override` for an audit actor; undefined when nothing explicit applies. `ask` (VM-899) passes when the owner
   * approved exactly this call (see `ask-context.ts`), else throws {@link AskRequired}; `deny` throws a 403.
   */
  overrideForActor(actor: string, capability: string, targetProject?: string | null): boolean | undefined {
    return this.overrideFor(this.subjectOfActor(actor), capability, targetProject);
  }

  /** {@link overrideForActor} for a subject (a request's grant: `subjectOf`). */
  overrideFor(
    subject: PermissionSubject | null,
    capability: string,
    targetProject?: string | null,
  ): boolean | undefined {
    const hit = this.override(subject, capability, targetProject);
    if (hit && !hit.allowed) {
      if (hit.entry.value === 'ask') {
        if (askApproved()) return true;
        throw new AskRequired(hit.entry);
      }
      throw permissionDenied(hit.entry);
    }
    return hit?.allowed;
  }

  /**
   * The finer service rules in one call: an explicit allow → true, an explicit deny → 403, else `legacy` (the existing
   * rule, equal to the shipped default).
   */
  check(actor: string, capability: string, targetProject: string | null, legacy: () => boolean): boolean {
    return this.overrideForActor(actor, capability, targetProject) ?? legacy();
  }
}

type LayerDocs = { permissions?: PermissionsDoc; permissions_until?: PermissionsUntilDoc } | undefined;

/** The live permission layers of the global config and a project's overrides (with expiries, VM-900). */
export function liveLayers(
  repos: Pick<PermissionRepos, 'config' | 'projects'>,
  project: string | null,
): PermissionLayers {
  return layersOf(repos.config.get()?.data, project ? repos.projects.get(project)?.config_overrides : undefined);
}

/** The permission layers of a global config document and a project's overrides (none = global only; VM-922). */
export function layersOf(global: unknown, project: unknown): PermissionLayers {
  const g = global as LayerDocs;
  const p = project as LayerDocs;
  return {
    global: g?.permissions,
    project: p?.permissions,
    until: { global: g?.permissions_until, project: p?.permissions_until },
  };
}

/**
 * A capability set to `ask` (task VM-899) that the current call has no approval for. The route guard turns it into
 * `409 confirmation_required` with an owner approval card; outside a route (no guard) it stays a 403.
 */
export class AskRequired extends HttpError {
  constructor(readonly entry: PermissionEntry) {
    const e = permissionDenied(entry);
    super(e.statusCode, e.code, e.message, e.details);
  }
}

/** The 403 of a capability a config layer denies (or sets to `ask` where no approval card can be raised). */
export function permissionDenied(entry: PermissionEntry): HttpError {
  const cap = capabilityOf(entry.capability);
  const how = entry.value === 'ask' ? 'needs the owner’s approval (ask)' : 'is denied';
  return new HttpError(
    403,
    'forbidden',
    `${cap?.label ?? entry.capability}: permissions.${entry.role} ${entry.key ?? entry.capability} ${how} ` +
      `(${entry.source} layer)`,
    {
      reason: 'permission_denied',
      capability: entry.capability,
      role: entry.role,
      value: entry.value,
      source: entry.source,
      key: entry.key,
    },
  );
}

/**
 * Inline owner checks inside handlers that follow permissions (task VM-917): for a run or controller, a config
 * layer's explicit `allow` of `capability` → true; its `deny` → 403 `permission_denied`; an unapproved `ask` → 409
 * owner card (VM-899); nothing explicit → undefined (the caller keeps today's check, which equals the default). The
 * owner and callers without a role are undefined too.
 */
export function explicitPermission(
  request: { principal: { grant: Grant } | null; server: { permissions?: PermissionService | undefined } },
  capability: string,
  targetProject?: string | null,
): boolean | undefined {
  const p = request.server.permissions;
  const grant = request.principal?.grant;
  if (!p || !grant || grant.kind === 'owner') return undefined;
  return p.overrideFor(p.subjectOf(grant), capability, targetProject);
}

/** What a danger switch widens: the switch, the layer that turned it on and its auto-revert time (VM-1927). */
export interface PermissionWidening {
  switch: DangerSwitch;
  layer: 'global' | 'project';
  until: string | null;
}

/**
 * Capabilities a switch opens through config keys or a service rule rather than a route: answering approvals
 * (`allow_approvals`, inbox service) and the security keys and gates (`allow_security_changes`, `allow_all`, danger
 * mode for the global controller; config service).
 */
const SWITCH_KEY_CAPABILITIES: Record<DangerSwitch, readonly string[]> = {
  allow_approvals: ['inbox.approve', 'safety.gate_approve'],
  allow_security_changes: ['config.write_security', 'safety.gates_edit'],
  allow_all: ['config.write_security', 'safety.gates_edit'],
  danger_mode: ['config.write_security', 'safety.gates_edit'],
};

/** Order a capability is attributed in when several switches open it: the narrowest first. */
const SWITCH_ORDER: readonly DangerSwitch[] = ['allow_approvals', 'allow_security_changes', 'allow_all', 'danger_mode'];

const opened = new Map<string, ReadonlySet<string>>();

/**
 * The capabilities `sw` opens for a controller role (VM-1927): its config-key capabilities, plus those of owner-only
 * routes (no scope of the role) that the switch's never-list lets through — `allow_all` for both controllers (a
 * project controller only on calls targeting its own project: the `/projects/:id` routes), danger mode for the global controller only. Derived
 * from the route map, so it follows `allowAllOpens` / `dangerModeOpens`.
 */
export function switchCapabilities(sw: DangerSwitch, role: PermissionRole): ReadonlySet<string> {
  const k = `${sw} ${role}`;
  const hit = opened.get(k);
  if (hit) return hit;
  const out = new Set<string>();
  const controller = role === 'global_controller' || role === 'project_controller';
  if (controller && (sw !== 'danger_mode' || role === 'global_controller')) {
    for (const cap of SWITCH_KEY_CAPABILITIES[sw]) out.add(cap);
    if (sw === 'allow_all' || sw === 'danger_mode') {
      const scopes = role === 'global_controller' ? ['controller', 'global_controller'] : ['controller'];
      for (const [op, cap] of Object.entries(ROUTE_CAPABILITIES)) {
        const route = (routes as Record<string, RouteDef | undefined>)[op];
        if (!route || !cap) continue;
        const own = route.scopes as readonly string[];
        if (!own.includes('owner') || own.some((s) => scopes.includes(s))) continue;
        // A project controller's switch opens calls on its own project only: here, the routes of one project.
        if (role === 'project_controller' && !route.path.startsWith('/projects/:')) continue;
        if (sw === 'allow_all' ? allowAllOpens(route) : dangerModeOpens(route)) out.add(cap);
      }
    }
  }
  opened.set(k, out);
  return out;
}

/**
 * The danger switches on for a controller role now (VM-1927), in {@link SWITCH_ORDER}: the global controller reads the
 * global config, a project controller its project's effective config (the global one without a project). Danger mode
 * counts for the global controller only. Empty for every other role.
 */
export function activeSwitches(
  repos: Pick<PermissionRepos, 'config' | 'projects'>,
  role: PermissionRole,
  project: string | null,
  nowMs: number,
): PermissionWidening[] {
  if (role !== 'global_controller' && role !== 'project_controller') return [];
  const global = (repos.config.get()?.data ?? {}) as ConfigOverrides;
  const overrides =
    role === 'project_controller' && project
      ? ((repos.projects.get(project)?.config_overrides ?? {}) as ConfigOverrides)
      : undefined;
  let config: Config;
  try {
    config = resolveConfig({ global, ...(overrides ? { project: overrides } : {}) }).config;
  } catch {
    return [];
  }
  const set = (overrides as { controllers?: Record<string, unknown> } | undefined)?.controllers ?? {};
  return SWITCH_ORDER.filter(
    (sw) => (sw !== 'danger_mode' || role === 'global_controller') && dangerActive(config, sw, nowMs),
  ).map((sw) => ({
    switch: sw,
    layer: set[sw] !== undefined ? 'project' : 'global',
    until: config.controllers[`${sw}_until`] ?? null,
  }));
}

/**
 * The switch that opens an entry now (VM-1927), if any: only a shipped default that is not `allow` (an explicit layer
 * value decides before any switch: `explicitPermission` runs first in the route guard and the inline checks).
 */
export function wideningOf(entry: PermissionEntry, active: readonly PermissionWidening[]): PermissionWidening | null {
  if (entry.source !== 'default' || entry.value === 'allow') return null;
  return active.find((w) => switchCapabilities(w.switch, entry.role).has(entry.capability)) ?? null;
}
