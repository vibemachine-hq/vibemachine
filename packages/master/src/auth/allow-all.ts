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
 */
import {
  allowAllOpens,
  dangerActive,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type DangerSwitch,
  type RouteDef,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/bus.js';
import type { Grant } from './tokens.js';

export { ALLOW_ALL_NEVER_OPS, ALLOW_ALL_NEVER_TAGS, allowAllOpens } from '@vibem/shared';

/** Audit event of an owner-only call a controller made under `allow_all`. */
export const ALLOW_ALL_EVENT = 'controller.allow_all';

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

  /**
   * Whether a controller may make this owner-only call under `allow_all`: the switch is on, the route is not on the
   * never-list and — for a project controller — the call targets its own project.
   */
  opens(
    grant: Grant | null | undefined,
    route: Pick<RouteDef, 'operationId' | 'tags'>,
    target: () => { kind: string; id?: string },
  ): boolean {
    if (grant?.kind !== 'controller' || !allowAllOpens(route) || !this.active(grant)) return false;
    if (grant.project === null) return true;
    const t = target();
    return t.kind === 'project' && t.id === grant.project;
  }

  /** Audits an owner-only call a controller made under `allow_all` (the summary names the switch). */
  audit(grant: Grant, what: string, data: Record<string, unknown> = {}): void {
    if (grant.kind !== 'controller') return;
    this.opts.events?.publish({
      type: ALLOW_ALL_EVENT,
      actor: `controller:${grant.project ?? 'global'}`,
      ...(grant.project ? { project_id: grant.project } : {}),
      summary: `${what} (controller under allow_all)`,
      data: { switch: 'allow_all', what, ...data },
    });
  }

  private config(projectId: string | null): Config | null {
    try {
      const global = (this.opts.repos.config.get()?.data ?? {}) as ConfigOverrides;
      const project = projectId ? this.opts.repos.projects.get(projectId) : undefined;
      if (projectId && !project) return null;
      return resolveConfig({
        global,
        ...(project ? { project: (project.config_overrides ?? {}) as ConfigOverrides } : {}),
      }).config;
    } catch {
      return null;
    }
  }
}

const audited = new WeakSet<object>();

/**
 * Inline owner checks opened by `allow_all` (task VM-290): true for the owner, and for a controller while the switch
 * is on for it (audited once per request with `what`). Project confinement was checked by the route guard already.
 */
export function ownerOrAllowAll(
  request: { principal: { grant: Grant } | null; server: { allowAll?: AllowAll | undefined } },
  what: string,
): boolean {
  const grant = request.principal?.grant;
  if (grant?.kind === 'owner') return true;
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
