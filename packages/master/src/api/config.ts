import { CALL_CONTEXT_HEADER, decodeCallContext, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/index.js';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { registerRoute, type RegisterDeps } from './register.js';

/** `GET|PATCH /config` and `/projects/:id/config` (SPEC §5, API.md). */
export function registerConfigRoutes(api: FastifyInstance, deps: RegisterDeps, config: ConfigService): void {
  const project = (ref: string) => {
    const p = deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  };
  /** A config layer's explicit value of a config-key capability for the caller (task VM-898, VM-1928). */
  const explicit = (principal: { grant?: Grant } | null, cap: string, projectId: string | null) => {
    const p = api.permissions;
    const hit = p?.override(p.subjectOf(principal?.grant), cap, projectId);
    // `ask` (VM-899) is decided only when the patch touches the keys (checkOwnerOnly).
    return hit ? (hit.entry.value === 'ask' ? hit.entry : hit.allowed) : undefined;
  };
  const writer = (principal: { grant?: Grant } | null, projectId: string | null = null) => {
    const security = explicit(principal, 'config.write_security', projectId);
    const gates = explicit(principal, 'safety.gates_edit', projectId);
    // VM-1928: approval channels and workflow keys (the danger presets write these too).
    const channels = explicit(principal, 'safety.approval_channels', projectId);
    const workflow = explicit(principal, 'config.write_workflow', projectId);
    const p = api.permissions;
    const subject = p?.subjectOf(principal?.grant) ?? null;
    return {
      owner: principal?.grant?.kind === 'owner',
      ...(security !== undefined ? { security } : {}),
      ...(gates !== undefined ? { gates } : {}),
      ...(channels !== undefined ? { channels } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
      // Which danger preset opened a key, for the audit summary (`controller under <switch>`).
      ...(p && subject
        ? { presetOf: (cap: string) => p.presetOf(subject, p.resolve(subject, cap, projectId), projectId) }
        : {}),
    };
  };
  // The global controller has standing rights on the global layer (task VM-346); project layers keep the rules.
  const globalWriter = (principal: { grant?: Grant } | null) => ({
    ...writer(principal),
    globalController: principal?.grant?.kind === 'controller' && principal.grant.project === null,
  });
  // The ETag of a config document is its version (global row or project), as for entities.
  registerRoute(api, routes.getConfig, deps, ({ query }) => config.global(query));
  registerRoute(api, routes.patchConfig, deps, ({ body, query, principal, ifMatch, request }) =>
    config.patchGlobal(body, actorOf(principal), ifMatch, {}, globalWriter(principal), undefined, {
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
      writer(principal, project(params.id).id),
      undefined,
      {
        force: query.force === true,
        confirmDanger: query.confirm_danger === true,
        reason: decodeCallContext(request.headers[CALL_CONTEXT_HEADER]).why,
      },
    ),
  );
}
