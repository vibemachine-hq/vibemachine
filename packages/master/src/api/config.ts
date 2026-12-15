import { CALL_CONTEXT_HEADER, decodeCallContext, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/index.js';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** Resolve key permissions for both ordinary patches and history writes at the target layer. */
export function configWriter(api: FastifyInstance, grant: Grant | undefined, projectId: string | null) {
  /** A config layer's explicit value of a config-key capability for the caller (task VM-898, VM-1928). */
  const explicit = (cap: string) => {
    const p = api.permissions;
    const hit = p?.override(p.subjectOf(grant), cap, projectId);
    // `ask` (VM-899) is decided only when the patch touches the keys (checkOwnerOnly).
    return hit ? (hit.entry.value === 'ask' ? hit.entry : hit.allowed) : undefined;
  };
  const layer = explicit(projectId === null ? 'config.write_global' : 'config.write');
  const security = explicit('config.write_security');
  const gates = explicit('safety.gates_edit');
  // VM-1928: approval channels and workflow keys (the danger presets write these too).
  const channels = explicit('safety.approval_channels');
  const workflow = explicit('config.write_workflow');
  const p = api.permissions;
  const subject = p?.subjectOf(grant) ?? null;
  return {
    globalController: projectId === null && grant?.kind === 'controller' && grant.project === null,
    owner: grant?.kind === 'owner',
    ...(layer !== undefined ? { layer } : {}),
    ...(security !== undefined ? { security } : {}),
    ...(gates !== undefined ? { gates } : {}),
    ...(channels !== undefined ? { channels } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
    // Which danger preset opened a key, for the audit summary (`controller under <switch>`).
    ...(p && subject
      ? { presetOf: (cap: string) => p.presetOf(subject, p.resolve(subject, cap, projectId), projectId) }
      : {}),
  };
}

/** `GET|PATCH /config` and `/projects/:id/config` (SPEC §5, API.md). */
export function registerConfigRoutes(api: FastifyInstance, deps: RegisterDeps, config: ConfigService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  // The ETag of a config document is its version (global row or project), as for entities.
  registerRoute(api, routes.getConfig, deps, ({ query }) => config.global(query));
  registerRoute(api, routes.patchConfig, deps, ({ body, query, principal, ifMatch, request }) =>
    config.patchGlobal(body, actorOf(principal), ifMatch, {}, configWriter(api, principal?.grant, null), undefined, {
      force: query.force === true,
      confirmDanger: query.confirm_danger === true,
      reason: decodeCallContext(request.headers[CALL_CONTEXT_HEADER]).why,
    }),
  );
  registerRoute(api, routes.checkConfig, deps, () => ({ dangling: config.dangling() }));
  registerRoute(api, routes.getDangerSwitches, deps, () => config.dangerState());
  registerRoute(api, routes.setDangerSwitch, deps, ({ body, principal, request }) =>
    config.setDanger(body, actorOf(principal), request.ip),
  );
  registerRoute(api, routes.getProjectConfig, deps, ({ params, query }) => config.project(project(params.id), query));
  registerRoute(api, routes.patchProjectConfig, deps, ({ params, body, query, principal, ifMatch, request }) =>
    config.patchProject(
      project(params.id),
      body,
      actorOf(principal),
      ifMatch,
      {},
      configWriter(api, principal?.grant, project(params.id).id),
      undefined,
      {
        force: query.force === true,
        confirmDanger: query.confirm_danger === true,
        reason: decodeCallContext(request.headers[CALL_CONTEXT_HEADER]).why,
      },
    ),
  );
}
