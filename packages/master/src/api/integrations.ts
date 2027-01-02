/**
 * Integrations API (SPEC §17.44, task VM-817): list/show for the owner and controllers (a project controller sees the
 * integrations its project may use), add/change/remove and Test connection. Credentials are refs: answers carry vault
 * secret names only. The global controller may rename, enable/disable, narrow kinds and test; where a credential goes
 * (url, auth, allowed projects, settings) stays the owner's unless `permissions` open `integrations.edit`.
 */
import { CLONE_FROM_URL, filtersOf, routes, type IntegrationAuthInput } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import type { LiveSmokeService } from '../integrations/live-smoke.js';
import type { IntegrationMcpProxy } from '../integrations/mcp-proxy.js';
import type { IntegrationOpsService } from '../integrations/ops.js';
import type { IntegrationService } from '../integrations/service.js';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { attachmentHeader } from './files.js';
import { ownerOnlyFields, pastedSecretsOnly, permissionOpens } from './owner-only.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * Trusting an MCP server's answers (VM-1306) lifts the merge hold for untrusted input (VM-856): the owner's alone, no
 * permission opens it.
 */
function trustedAnswersOwnerOnly(body: { mcp?: { trusted_answers?: boolean } | null }): void {
  if (body.mcp?.trusted_answers === undefined) return;
  throw new HttpError(403, 'forbidden', 'only the owner can change mcp.trusted_answers', {
    fields: ['mcp.trusted_answers'],
  });
}

/**
 * Whose address the clone URLs name decides where the credential goes and moves the stored remotes (VM-3182): the
 * owner's alone. Settings are replaced as a whole, so leaving it out switches it off.
 */
function cloneAddressOwnerOnly(settings: Record<string, unknown> | undefined, now: unknown): void {
  if (!settings || (settings[CLONE_FROM_URL] === true) === (now === true)) return;
  throw new HttpError(403, 'forbidden', `only the owner can change settings.${CLONE_FROM_URL}`, {
    fields: [`settings.${CLONE_FROM_URL}`],
  });
}

/** The credentials of an integration a non-owner adds or tests: its own values, no stored secrets (VM-2349). */
function pastedAuthOnly(auth: IntegrationAuthInput | undefined): void {
  const extra = Object.entries(auth?.extra ?? {}).map(([key, input]) => [`auth.extra.${key}`, input] as const);
  pastedSecretsOnly({ 'auth.secret': auth?.secret, ...Object.fromEntries(extra) });
}

export function registerIntegrationRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  integrations: IntegrationService,
  smoke?: LiveSmokeService,
  agents?: { ops: IntegrationOpsService; mcp: IntegrationMcpProxy },
): void {
  const viewerOf = (principal: { grant: { kind: string; project?: string | null } } | null) =>
    principal?.grant.kind === 'controller' ? { projectId: principal.grant.project ?? null } : {};

  registerRoute(api, routes.listIntegrations, deps, ({ query, principal }) =>
    pageList(integrations.list(viewerOf(principal)), query, principal, {
      filters: filtersOf(routes.listIntegrations),
      sort: (i) => [i.created_at, i.id],
    }),
  );
  registerRoute(api, routes.getIntegration, deps, ({ params, principal }) =>
    integrations.get(params.ref, viewerOf(principal)),
  );
  registerRoute(api, routes.createIntegration, deps, ({ body, principal }) => {
    // Which run modes an ai integration may serve (VM-903) is the owner's, whatever permissions open.
    if (principal?.grant.kind !== 'owner') {
      ownerOnlyFields(body, ['run_modes']);
      trustedAnswersOwnerOnly(body);
      cloneAddressOwnerOnly(body.settings, false);
      pastedAuthOnly(body.auth);
    }
    return integrations.create(body, actorOf(principal));
  });
  registerRoute(api, routes.patchIntegration, deps, ({ params, body, ifMatch, principal, request }) => {
    if (principal?.grant.kind !== 'owner') {
      // Credentials stay the owner's always; where they are sent and who may use them unless permissions open it.
      // So do the run modes an ai integration may serve (VM-903): controllers must not widen them.
      ownerOnlyFields(body, ['auth', 'run_modes']);
      trustedAnswersOwnerOnly(body);
      // "MCP for agents" (VM-821) sends the credential to a server for runs: like the url, the owner's.
      ownerOnlyFields(
        body,
        ['url', 'allowed_projects', 'settings', 'mcp'],
        permissionOpens(request, 'integrations.edit'),
      );
      if (body.settings)
        cloneAddressOwnerOnly(body.settings, integrations.get(params.ref, {}).settings[CLONE_FROM_URL]);
    }
    return integrations.change(params.ref, body, ifMatch, actorOf(principal));
  });
  registerRoute(api, routes.deleteIntegration, deps, ({ params, query, ifMatch, principal, request }) => {
    if (principal?.grant.kind !== 'owner' && query.delete_secret === true) {
      ownerOnlyFields(query, ['delete_secret'], permissionOpens(request, 'secrets.write'));
    }
    return integrations.delete(params.ref, actorOf(principal), { deleteSecret: query.delete_secret === true, ifMatch });
  });
  registerRoute(api, routes.testIntegration, deps, ({ params, principal }) =>
    integrations.test(params.ref, actorOf(principal)),
  );
  registerRoute(api, routes.getIntegrationProviders, deps, () => ({ items: integrations.providers() }));
  registerRoute(api, routes.testIntegrationDraft, deps, ({ body, principal }) => {
    if (principal?.grant.kind !== 'owner') pastedAuthOnly(body.auth);
    return integrations.testDraft(body);
  });
  // Live smoke (§17.44.9, VM-822): the master calls the providers with the SMOKE_* test-account secrets.
  registerRoute(api, routes.runIntegrationSmoke, deps, ({ body, principal }) => {
    if (!smoke) throw new HttpError(503, 'unavailable', 'live smoke needs the secrets vault');
    return smoke.run(body.providers, actorOf(principal));
  });
  registerRoute(api, routes.getIntegrationSmoke, deps, () => smoke?.last() ?? null);
  // Agent access (§17.44.6, VM-821): ops and the MCP proxy run on the master with the integration's credential.
  const callerOf = (principal: { grant: Grant } | null) => {
    if (!principal) throw new HttpError(401, 'unauthorized', 'authentication required');
    return { grant: principal.grant };
  };
  const unavailable = () => new HttpError(503, 'unavailable', 'integration ops need the database');
  registerRoute(api, routes.getIntegrationOps, deps, ({ params, query, principal }) => {
    if (!agents) throw unavailable();
    return { items: agents.ops.list(params.ref, callerOf(principal), query.project) };
  });
  registerRoute(api, routes.callIntegrationOp, deps, ({ params, body, principal }) => {
    if (!agents) throw unavailable();
    return agents.ops.call(params.ref, params.op, body, callerOf(principal), actorOf(principal));
  });
  registerRoute(api, routes.getCiArtifactZip, deps, async ({ params, query, principal, reply }) => {
    if (!agents) throw unavailable();
    const { artifact, data } = await agents.ops.ciArtifact(
      params.ref,
      { run: params.run, artifact: params.artifact, ...query },
      callerOf(principal),
      actorOf(principal),
    );
    // No content-length: the listed size is the host's word, a wrong one would cut the answer off.
    reply
      .type('application/zip')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store')
      .header('content-disposition', attachmentHeader(`${artifact.name}.zip`));
    return reply.send(Readable.from(data, { objectMode: false })) as never;
  });
  registerRoute(api, routes.integrationMcp, deps, async ({ params, body, principal, request, reply }) => {
    if (!agents) throw unavailable();
    const header = (name: string) => {
      const v = request.headers[name];
      return Array.isArray(v) ? v[0] : v;
    };
    const answer = await agents.mcp.handle(params.ref, body, callerOf(principal), actorOf(principal), {
      session: header('mcp-session-id'),
      protocol: header('mcp-protocol-version'),
    });
    if (answer.session) reply.header('mcp-session-id', answer.session);
    reply.status(answer.status);
    return answer.body;
  });
  // Streamable HTTP clients open a GET stream and end sessions with DELETE: the proxy offers neither (JSON answers to
  // POSTs only), and 405 is the answer the MCP spec lets them fall back on.
  for (const method of ['GET', 'DELETE'] as const) {
    api.route({
      method,
      url: '/integrations/:ref/mcp',
      handler: (_request, reply) => reply.code(405).header('allow', 'POST').send(),
    });
  }
  registerRoute(api, routes.getProjectIntegrations, deps, ({ target }) => {
    if (target.kind !== 'project') throw HttpError.notFound('project not found');
    return integrations.roles(target.id);
  });
}
