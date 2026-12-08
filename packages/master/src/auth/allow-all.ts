/**
 * `controllers.allow_all` for API routes and owner-only actions (task VM-290, part B of VM-264; SPEC §10 "Danger
 * switches"). While the switch is on (and before its `allow_all_until`) for a controller — in its project's effective
 * config for a project controller, in the global config for the global controller — the controller passes owner-only
 * route scopes and the inline owner checks that are opened (`ownerOrAllowAll`). A project controller stays confined to
 * its project: it gets owner-only routes only for calls that target its own project.
 *
 * Never opened (`ALLOW_ALL_NEVER_TAGS`, `ALLOW_ALL_NEVER_OPS`): the danger switches themselves, sign-in/sessions,
 * API tokens, secret values, provider accounts and their credentials, owner shells and browsers, the owner's devices
 * and notification channels, provisioning (root on new machines, join tokens) and the owner's own conversation with
 * sessions (taking over a run, talking to a controller as the owner). Runs, nodes and join tokens never get it.
 * Destructive calls keep the confirmation flow unless `allow_approvals` is on too.
 *
 * Danger mode (task VM-472): while `controllers.danger_mode` is on, the global controller passes owner-only routes like
 * the owner, with a much shorter never-list (`dangerModeOpens`: sign-in/sessions, API tokens, secret values, the danger
 * switches). Every call it makes in that window — each write, and each owner-only read — is audited as
 * `controller.danger` with `danger: true`.
 */
import {
  allowAllOpens,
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

  /** Whether `sw` is on for this grant: only controllers; a project controller's project config, else global. */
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
   * Whether a controller may make this owner-only call under `allow_all`: the switch is on, the route is not on the
   * never-list and — for a project controller — the call targets its own project. Under danger mode the global
   * controller passes every owner-only route but danger mode's own never-list.
   */
  opens(
    grant: Grant | null | undefined,
    route: Pick<RouteDef, 'operationId' | 'tags'>,
    target: () => { kind: string; id?: string },
  ): boolean {
    if (this.dangerMode(grant)) return dangerModeOpens(route);
    if (grant?.kind !== 'controller' || !allowAllOpens(route) || !this.active(grant)) return false;
    if (grant.project === null) return true;
    const t = target();
    return t.kind === 'project' && t.id === grant.project;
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
      summary: `${what} (global controller under danger mode)`,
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

/**
 * Inline owner checks opened by `allow_all` (task VM-290): true for the owner, and for a controller while the switch
 * is on for it (audited once per request with `what`). Project confinement was checked by the route guard already.
 */
export function ownerOrAllowAll(
  request: {
    principal: { grant: Grant } | null;
    server: { allowAll?: AllowAll | undefined; permissions?: PermissionService | undefined };
  },
  what: string,
  /**
   * The check's catalog capability (task VM-917): a config layer's explicit allow opens it for a run or controller,
   * its deny closes it (403 `permission_denied`, also under `allow_all`); nothing explicit keeps the rule above.
   */
  capability?: string,
  targetProject?: string | null,
): boolean {
  const grant = request.principal?.grant;
  if (grant?.kind === 'owner') return true;
  if (capability && explicitPermission(request, capability, targetProject) === true) return true;
  if (!controllerUnderAllowAll(request)) return false;
  if (grant && !audited.has(request)) {
    audited.add(request);
    request.server.allowAll?.audit(grant, what);
  }
  return true;
}

/** Whether the caller is a controller with `allow_all` on (no audit; for passing `trusted` down to services). */
export function controllerUnderAllowAll(request: {
  principal: { grant: Grant } | null;
  server: { allowAll?: AllowAll | undefined };
}): boolean {
  const grant = request.principal?.grant;
  return grant?.kind === 'controller' && (request.server.allowAll?.active(grant) ?? false);
}
