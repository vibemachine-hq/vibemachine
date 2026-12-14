/**
 * Danger switches at the API (task VM-290; VM-1928 SPEC §10 "Danger switches"). `allow_approvals`,
 * `allow_security_changes` and `allow_all` are permission presets (`presets.ts`): turned on, they write `allow` keys
 * with an expiry into `permissions.<controller role>`, and only those permissions open anything — the route guard
 * (an explicit allow opens a route past its scope), the inline owner checks below and the config and inbox services.
 * This class audits calls a preset opened (`controller.allow_all`) and tells clients whether a preset is on (`active`:
 * the tool list, `whoami`), which opens nothing by itself.
 *
 * Never opened, by any preset or layer: owner-only capabilities (`Capability.ownerOnly`) — the danger switches,
 * sign-in/sessions, API tokens, secret values, provider accounts, owner shells and browsers, the owner's devices and
 * preferences, provisioning and the owner's own conversation with sessions. Runs, nodes and join tokens never get it.
 *
 * Danger mode (task VM-472; trimmed by VM-1929): while `controllers.danger_mode` is on, the global controller passes
 * owner-only routes like the owner, with a much shorter never-list (`dangerModeOpens`: sign-in/sessions, API tokens,
 * secret values, the danger switches). Every call it makes in that window — each write, and each owner-only read — is
 * audited as `controller.danger` with `danger: true`.
 */
import {
  dangerActive,
  dangerModeOpens,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type DangerSwitch,
  type RouteDef,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { Grant } from './tokens.js';
import { explicitPermission, type PermissionService } from './permissions.js';

export {
  ALLOW_ALL_NEVER_OPS,
  ALLOW_ALL_NEVER_TAGS,
  allowAllOpens,
  DANGER_MODE_NEVER_OPS,
  DANGER_MODE_NEVER_TAGS,
  dangerModeOpens,
} from '@vibem/shared';

/** Audit event of an owner-only call a controller made under `allow_all`. */
export const ALLOW_ALL_EVENT = 'controller.allow_all';
/** Audit event of a call the global controller made while danger mode is on (task VM-472). */
export const DANGER_CALL_EVENT = 'controller.danger';

export interface AllowAllOptions {
  repos: Pick<Repositories, 'config' | 'projects'>;
  now?: () => number;
  events?: Pick<EventBus, 'publish'>;
}

export class AllowAll {
  private readonly now: () => number;

  constructor(private readonly opts: AllowAllOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Whether `sw` is on for this grant (its marker; opens nothing by itself — the preset's permissions do): only
   * controllers; a project controller's project config, else global. For tool lists and `whoami`.
   */
  active(grant: Grant | null | undefined, sw: DangerSwitch = 'allow_all'): boolean {
    if (grant?.kind !== 'controller') return false;
    const config = this.config(grant.project);
    if (config === null) return false;
    if (dangerActive(config, sw, this.now())) return true;
    // Danger mode (task VM-471) implies allow_all for the global controller, for the same window.
    return sw === 'allow_all' && grant.project === null && dangerActive(config, 'danger_mode', this.now());
  }

  /** Whether danger mode is on and this is the global controller (task VM-472): its grant acts like the owner's. */
  dangerMode(grant: Grant | null | undefined): boolean {
    if (grant?.kind !== 'controller' || grant.project !== null) return false;
    const config = this.config(null);
    return config !== null && dangerActive(config, 'danger_mode', this.now());
  }

  /**
   * Whether danger mode lets the global controller make this owner-only call: every owner-only route but danger
   * mode's own never-list. The presets open routes through permissions instead (VM-1928).
   */
  opens(grant: Grant | null | undefined, route: Pick<RouteDef, 'operationId' | 'tags'>): boolean {
    return this.dangerMode(grant) && dangerModeOpens(route);
  }

  /**
   * Audits an owner-only call a controller made under `allow_all` (the summary names the switch). Under danger mode
   * the call is audited by `auditDanger` instead (register.ts), and inline checks as `controller.danger`.
   */
  audit(grant: Grant, what: string, data: Record<string, unknown> = {}): void {
    if (grant.kind !== 'controller') return;
    if (this.dangerMode(grant)) {
      this.auditDanger(grant, what, data);
      return;
    }
    this.opts.events?.publish({
      type: ALLOW_ALL_EVENT,
      actor: `controller:${grant.project ?? 'global'}`,
      ...(grant.project ? { project_id: grant.project } : {}),
      summary: `${what} (controller under allow_all)`,
      data: { switch: 'allow_all', what, ...data },
    });
  }

  /** Audits a call of the global controller under danger mode: `controller.danger` with `danger: true` (VM-472). */
  auditDanger(grant: Grant, what: string, data: Record<string, unknown> = {}): void {
    if (grant.kind !== 'controller') return;
    this.opts.events?.publish({
      type: DANGER_CALL_EVENT,
      actor: 'controller:global',
      summary: `${what} (Controller under danger mode)`,
      data: { danger: true, what, ...data },
    });
  }

  /**
   * The effective config of a controller's project (or the global one). Asked on every controller request: resolving
   * (validating and merging every layer) took ~14 % of a tasks/next call, so the last result per project is kept while
   * its layers stay the same (VM-1213). Read-only here: only the danger switches are looked at.
   */
  private config(projectId: string | null): Config | null {
    try {
      const global = (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides;
      const project = projectId ? this.opts.repos.projects.get(projectId) : undefined;
      if (projectId && !project) return null;
      const layers = {
        global,
        ...(project ? { project: (project.config_overrides ?? {}) as ConfigOverrides } : {}),
      };
      const key = JSON.stringify(layers);
      const cached = this.resolved.get(projectId);
      if (cached?.key === key) return cached.config;
      const config = resolveConfig(layers).config;
      if (this.resolved.size >= 256) this.resolved.clear();
      this.resolved.set(projectId, { key, config });
      return config;
    } catch {
      return null;
    }
  }

  private readonly resolved = new Map<string | null, { key: string; config: Config }>();
}

const audited = new WeakSet<object>();

type PermittedRequest = {
  principal: { grant: Grant } | null;
  server: { allowAll?: AllowAll | undefined; permissions?: PermissionService | undefined };
};

/**
 * Inline owner checks inside handlers (task VM-290, VM-917, VM-1928): true for the owner; for a run or controller when
 * a config layer explicitly allows `capability` (a danger preset's key included — such a call is audited once per
 * request as `controller.allow_all` with `what`); its deny closes it (403 `permission_denied`), an unapproved `ask`
 * asks the owner (409). Under danger mode the global controller passes too (audited as `controller.danger`).
 */
export function ownerOrPermitted(
  request: PermittedRequest,
  what: string,
  capability: string,
  targetProject?: string | null,
): boolean {
  const grant = request.principal?.grant;
  if (grant?.kind === 'owner') return true;
  if (!grant) return false;
  if (explicitPermission(request, capability, targetProject) === true) {
    if (grant.kind === 'controller' && !audited.has(request) && presetBehind(request, capability, targetProject)) {
      audited.add(request);
      request.server.allowAll?.audit(grant, what);
    }
    return true;
  }
  if (!request.server.allowAll?.dangerMode(grant)) return false;
  if (!audited.has(request)) {
    audited.add(request);
    request.server.allowAll.audit(grant, what);
  }
  return true;
}

/**
 * Whether the caller is a controller a layer (or a danger preset) explicitly allows `capability`, or the global
 * controller under danger mode (no audit, no refusal; for passing `trusted` down to services).
 */
export function controllerPermitted(
  request: PermittedRequest,
  capability: string,
  targetProject?: string | null,
): boolean {
  const grant = request.principal?.grant;
  if (grant?.kind !== 'controller') return false;
  if (request.server.allowAll?.dangerMode(grant)) return true;
  const p = request.server.permissions;
  return p?.override(p.subjectOf(grant), capability, targetProject)?.allowed === true;
}

/** Whether the explicit allow of `capability` for the caller is a danger preset's key (VM-1928: audited). */
function presetBehind(request: PermittedRequest, capability: string, targetProject?: string | null): boolean {
  const p = request.server.permissions;
  const subject = p?.subjectOf(request.principal?.grant);
  if (!p || !subject) return false;
  return p.presetOf(subject, p.resolve(subject, capability, targetProject), targetProject) !== null;
}
