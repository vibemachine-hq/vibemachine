import {
  API_PREFIX,
  CALL_CONTEXT_HEADER,
  CONFIRM_HEADER,
  decodeCallContext,
  deprecationHeaders,
  encodeCallContext,
  sentToInbox,
  type PermissionEntry,
  type RouteDef,
} from '@vibem/shared';
import { validationIssues } from './validation-issues.js';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertOneProject, authorize, resolveTargets, scopeAllows, type AccessTarget } from '../auth/authorize.js';
import { ownerOnlyDetails, withOwnerOnlyCall } from '../auth/owner-only-call.js';
import type { RefusedCall } from '../runs/owner-only-cards.js';
import { withAskApproval } from '../auth/ask-context.js';
import { routeCapability } from '../auth/permission-routes.js';
import { AskRequired, permissionDenied } from '../auth/permissions.js';
import type { Principal } from '../auth/routes.js';
import { sessionRunId } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { CallFacts } from '../confirmations/service.js';
import { isSecretMarker, SECRET_NOT_STORED } from '../db/repositories/idempotency.js';
import { checkVersion, HttpError } from '../errors.js';
import { annotate } from '../observability/context.js';
import { actorOf } from './actor.js';
import { projectFields } from './list.js';

export { checkVersion };

type Out<S> = S extends z.ZodType ? z.output<S> : undefined;

/** What a registry route handler receives: validated input and the authorised caller. */
export type RouteCall<R extends RouteDef> = BaseCall<R> & (R extends { ifMatch: true } ? VersionCheck : unknown);

interface BaseCall<R extends RouteDef> {
  params: Out<R['params']>;
  query: Out<R['query']>;
  body: Out<R['body']>;
  /** Null only on public routes. */
  principal: Principal | null;
  /** The project the request targets (resolved once by the guard). */
  target: AccessTarget;
  request: FastifyRequest;
  reply: FastifyReply;
}

/** Only for routes marked `ifMatch` in the registry: any other write refuses the header (VM-2948). */
export interface VersionCheck {
  /**
   * Optimistic concurrency (SPEC §17.1): versions from `If-Match`, or undefined when the header is absent or `*`
   * (last writer wins).
   */
  ifMatch: number[] | undefined;
  /** Throws `409 version_conflict` (with the current entity) when `If-Match` names another version; returns it. */
  expectVersion<T extends { version: number }>(current: T): T;
}

export type RouteHandler<R extends RouteDef> = (
  call: RouteCall<R>,
) => Promise<z.input<R['response']>> | z.input<R['response']>;

export interface RegisterDeps {
  repos: Pick<Repositories, 'projects' | 'tasks' | 'runs' | 'memory' | 'inbox'> &
    Partial<Pick<Repositories, 'idempotency' | 'jobs' | 'artifacts'>>;
}

/**
 * A VibeMachine token in a response (task VM-325): the backstop for a route not marked `returnsSecret` — such a
 * response is not stored either (`redact.ts` uses the same shape).
 */
const OWN_TOKEN = /vbm_[A-Za-z0-9_-]{16,}/;
/** Operations allowed on a trashed project (task 452); a pipeline run that still runs there can be stopped (VM-3053). */
const TRASH_OPS = new Set<string>(['restoreProject', 'purgeProject', 'deleteProject', 'cancelPipelineRun']);
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;
/** Keys being executed right now (per repository instance): a concurrent duplicate gets 409. */
const inflight = new WeakMap<object, Set<string>>();

/** JSON with sorted object keys, so equal bodies hash equally regardless of key order. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function principalKey(principal: Principal): string {
  return principal.via === 'token' ? `token:${principal.token.id}` : 'owner';
}

function parse<S extends z.ZodType>(schema: S | undefined, value: unknown, where: string): unknown {
  if (!schema) return undefined;
  const res = schema.safeParse(value ?? (where === 'body' ? {} : value));
  if (!res.success) {
    // VM-1770: the exact path and what is expected there (allowed keys, required fields, union types).
    const issues = validationIssues(res.error.issues, where, schema, value);
    throw new HttpError(400, 'validation_failed', `invalid request ${where}`, issues);
  }
  return res.data;
}

const ETAG_ITEM = /^(?:W\/)?"?(\d{1,15})"?$/;

/** Parses `If-Match` (`"3"`, `W/"3"`, `3`, lists, `*`) into versions; malformed → 400. */
export function parseIfMatch(header: string | string[] | undefined): number[] | undefined {
  if (header === undefined) return undefined;
  const raw = (Array.isArray(header) ? header.join(',') : header).trim();
  if (raw === '*') return undefined;
  const versions = raw.split(',').map((part) => ETAG_ITEM.exec(part.trim())?.[1]);
  if (raw === '' || versions.some((v) => v === undefined)) {
    throw new HttpError(400, 'bad_request', 'If-Match must be an entity version ETag, e.g. "3"');
  }
  return versions.map(Number);
}

/** `If-Match` as it is stored with a call the owner decides later (`"3"`, `"3", "4"`); undefined without a condition. */
function ifMatchOf(request: FastifyRequest): string | undefined {
  return parseIfMatch(request.headers['if-match'])?.map(etagOf).join(', ');
}

/**
 * `If-Match` on a write that has no version to check (VM-2948): refused, or the caller would believe the write was
 * protected. `*` asks for no check and passes.
 */
function unversionedWrite(route: RouteDef, ifMatch: unknown): HttpError | undefined {
  if (ifMatch === undefined || route.ifMatch || route.method === 'GET') return undefined;
  return new HttpError(
    400,
    'bad_request',
    `${route.method} ${route.path} has no version to check: repeat the call without If-Match (--if-version)`,
    { reason: 'if_match_unsupported', operation: route.operationId },
  );
}

/** {@link unversionedWrite} for the sign-in writes, which are not registered with {@link registerRoute}. */
export function refuseIfMatch(route: RouteDef, request: FastifyRequest): void {
  const err = unversionedWrite(route, parseIfMatch(request.headers['if-match']));
  if (err) throw err;
}

/** Strong entity tag of a versioned entity (`"3"`). */
export const etagOf = (version: number) => `"${version}"`;

function isVersioned(value: unknown): value is { version: number } {
  return typeof value === 'object' && value !== null && Number.isInteger((value as { version?: unknown }).version);
}

/**
 * Registers a route from the shared registry (`packages/shared/src/api/routes.ts`) on the `/api/v1` scope. Every
 * request passes the scope guard before validation: 401 without (valid) credentials, 403 when the caller's scope is
 * not listed or a project-confined token targets another project, 404 when a confined token names a missing object.
 */
export function registerRoute<R extends RouteDef>(
  api: FastifyInstance,
  route: R,
  deps: RegisterDeps,
  handler: RouteHandler<R>,
  options: { validate?: (call: RouteCall<R>) => void } = {},
): void {
  api.route({
    method: route.method,
    url: route.path,
    ...(route.bodyLimit ? { bodyLimit: route.bodyLimit } : {}),
    // An owner-only refusal (route-level or of owner-only fields) names the refused call and, for a controller or chat
    // session, the owner_action card the master filed for it (VM-1419, VM-1767).
    handler: async (request, reply) => {
      try {
        return await handle(request, reply);
      } catch (err) {
        throw ownerOnlyCard(err, route, request);
      }
    },
  });

  async function handle(request: FastifyRequest, reply: FastifyReply) {
    // Deprecated routes say so on every answer (task VM-862): `Deprecation` + `Sunset`; aliases of the integrations
    // migration also `Link: <successor>; rel="successor-version"` with the addressed record filled in (VM-819).
    if (route.deprecated) {
      const d = route.deprecated;
      const ref = Object.values((request.params ?? {}) as Record<string, string>)[0];
      const successor = d.successor && ref ? d.successor.replace(':ref', encodeURIComponent(ref)) : d.successor;
      reply.headers(deprecationHeaders({ ...d, ...(successor ? { successor } : {}) }));
    }
    const raw = { params: request.params, query: request.query, body: request.body };
    let targets: ReturnType<typeof resolveTargets> | undefined;
    const lazyTargets = () => (targets ??= resolveTargets(route, raw, deps.repos));
    const lazyTarget = (): AccessTarget => lazyTargets()[0];
    const grant = request.principal?.grant ?? null;
    const allowAll = request.server.allowAll;
    const permissions = request.server.permissions;
    const dry = route.dryRunScopes && (request.body as { dry_run?: unknown } | null | undefined)?.dry_run === true;
    const capability = dry ? undefined : routeCapability(route.operationId);
    const guarded: RouteDef = dry ? { ...route, scopes: route.dryRunScopes! } : route;
    // The caller's role, resolved at most once per request.
    let subject: ReturnType<NonNullable<typeof permissions>['subjectOf']> | undefined;
    const subjectOf = () => (subject ??= permissions?.subjectOf(grant) ?? null);
    const targetProject = () => {
      const t = lazyTarget();
      return t.kind === 'project' ? t.id : null;
    };
    const skipsConfirmation = () => {
      if (!permissions || grant?.kind !== 'controller') return false;
      const allowed = (cap: string) => permissions.override(subjectOf(), cap, targetProject())?.allowed === true;
      return allowed('safety.skip_confirmations') || (!!allowAll?.dangerMode(grant) && allowed('inbox.approve'));
    };
    // A capability set to `ask` on the way (VM-899): the call needs the owner's confirmation below.
    let askEntry: PermissionEntry | undefined;
    // The explicit value of the route's capability for the caller, when it decided (VM-898).
    let decidedBy: PermissionEntry | undefined;
    const viaDanger = authorize(grant, guarded, lazyTargets, {
      invalidToken: request.invalidToken,
      ...(capability ? { capability } : {}),
      // The refused call (VM-1419): a session's CLI offers it to the owner as an owner_action chat request.
      ownerOnly: () => ({
        ...ownerOnlyDetails(route.operationId, route.method, request.url, request.body, request.server.redactor),
        actor: actorOf(request.principal),
      }),
      // Danger mode (VM-472): the global controller passes owner-only routes but its never-list.
      allowAll: () => allowAll?.opens(grant, route) ?? false,
      // permissions.<role> (task VM-898): a layer's explicit value of the route's capability decides.
      ...(permissions && capability
        ? {
            permission: () => {
              const hit = permissions.override(subjectOf(), capability, targetProject());
              if (hit?.entry.value === 'ask') askEntry = hit.entry;
              decidedBy = hit?.entry;
              return hit;
            },
          }
        : {}),
      ...(permissions
        ? {
            crossProject: () => {
              const hit = permissions.override(
                subjectOf(),
                route.method === 'GET' ? 'projects.read_other' : 'projects.write_other',
              );
              if (hit?.entry.value === 'ask') askEntry ??= hit.entry;
              return hit?.allowed === true || hit?.entry.value === 'ask';
            },
          }
        : {}),
    });
    if (grant) assertOneProject(route, raw, deps.repos);
    // A controller let past an owner-only scope by a danger preset's key (VM-1928): audited as `controller.allow_all`.
    const viaPreset =
      grant?.kind === 'controller' &&
      decidedBy?.value === 'allow' &&
      route.scopes.includes('owner') &&
      !scopeAllows(grant, route.scopes) &&
      permissions?.presetOf(subjectOf()!, decidedBy, targetProject()) === 'allow_all';
    const viaAllowAll = viaDanger || viaPreset;
    // Without an inbox no one can approve an `ask`: it stays a refusal.
    if (askEntry && !request.server.confirmations) throw permissionDenied(askEntry);
    annotateRequest(request.principal, lazyTarget());
    // Idempotency lookup first, so a replay (or a key reused for another request) is not counted against the run's
    // content guards (tasks_created, …); it still counts as an API call and against the rate (bug 188).
    let idem: IdempotencyContext | undefined;
    let idemError: unknown;
    try {
      idem = idempotencyContext(route, request, raw, deps);
    } catch (err) {
      idemError = err;
    }
    let result: Awaited<ReturnType<RouteHandler<R>>>;
    let fields: string[] | undefined;
    try {
      request.server.guards?.check(request.principal, route.operationId, route.method, route.path, request.body, {
        replay: idemError !== undefined || idem?.replay !== undefined,
        approved: request.server.confirmations?.isReplay(grant) ?? false,
      });
      if (idemError !== undefined) throw idemError;
      if (idem?.replay) {
        reply.status(idem.replay.status).header('idempotent-replayed', 'true');
        if (isVersioned(idem.replay.response)) reply.header('etag', etagOf(idem.replay.response.version));
        return idem.replay.response;
      }
      const t = lazyTarget();
      // A project in the trash (task 452) is frozen: only reads, restore, purge and stopping a pipeline run.
      // Inbox items stay closable (task VM-677): the owner must be able to answer, resolve and mute them.
      if (
        t.kind === 'project' &&
        route.method !== 'GET' &&
        !TRASH_OPS.has(route.operationId) &&
        !route.path.startsWith('/inbox/')
      ) {
        if (deps.repos.projects.get(t.id)?.status === 'deleted') {
          throw HttpError.conflict('the project is in the trash; restore it first', { reason: 'project_deleted' });
        }
      }
      const ifMatch = parseIfMatch(request.headers['if-match']);
      const unversioned = unversionedWrite(route, ifMatch);
      if (unversioned) throw unversioned;
      // Parsing runs inside the try: a validation error must release the idempotency slot (bug 187).
      const call = {
        params: parse(route.params, request.params, 'params'),
        query: parse(route.query, request.query, 'query'),
        body: parse(route.body, request.body, 'body'),
        principal: request.principal,
        target: lazyTarget(),
        request,
        reply,
        ifMatch,
        expectVersion: <T extends { version: number }>(current: T) => checkVersion(current, ifMatch),
      } as unknown as RouteCall<R>;
      fields = (call.query as { fields?: string[] } | undefined)?.fields;
      // A request the handler would refuse anyway must not ask the owner first (task VM-30).
      options.validate?.(call);
      // Destructive controller calls need the owner's approval (task 147); a replay above was confirmed already.
      // `safety.skip_confirmations` explicitly allowed skips it (the allow_all + allow_approvals presets together, task
      // VM-290/VM-1928; under danger mode with allow_approvals). A capability set to `ask` (VM-899) always does.
      const confirmations = request.server.confirmations;
      const confirmHeader = request.headers[CONFIRM_HEADER];
      // The condition belongs to the call the owner approves (VM-2297).
      const asked = { ...raw, if_match: ifMatchOf(request) };
      const confirmation =
        confirmations?.check(grant, route, asked, confirmHeader, t.kind === 'project' ? t.id : null, {
          ask: askEntry,
          skipDestructive: skipsConfirmation(),
          facts: callFacts(request),
        }) ??
        // An approval a service-level `ask` asked for (the guard cannot know before the handler runs).
        confirmations?.approved(grant, route, asked, confirmHeader);
      // Danger mode (task VM-472): every write of the global controller and every owner-only call it makes is
      // audited with `danger: true`, failed ones too.
      const danger = grant && allowAll?.dangerMode(grant) && (route.method !== 'GET' || viaAllowAll) ? grant : null;
      const dangerData = {
        operation: route.operationId,
        method: route.method,
        path: request.url.split('?')[0],
        owner_only: viaAllowAll,
        ...(t.kind === 'project' ? { target_project: t.id } : {}),
      };
      // Executed by the master when the owner approved it (VM-1035): a repeat answers the stored result.
      if (confirmation?.stored) {
        const stored = await confirmation.stored();
        reply.status(stored.status);
        return stored.body as never;
      }
      try {
        result = await withAskApproval(confirmation !== undefined, () => handler(call));
      } catch (caught) {
        // A service found a capability set to `ask` (VM-899): the owner is asked to approve exactly this call.
        const err =
          caught instanceof AskRequired
            ? (confirmations?.askRequired(
                grant,
                route,
                asked,
                caught.entry,
                t.kind === 'project' ? t.id : null,
                callFacts(request),
              ) ?? caught)
            : caught;
        if (danger) {
          const status = err instanceof HttpError ? err.statusCode : 500;
          allowAll?.auditDanger(danger, `${route.operationId} (${route.method} ${route.path}) failed`, {
            ...dangerData,
            status,
          });
        }
        throw err;
      }
      confirmation?.commit({ status: route.status ?? 200, body: result });
      if (danger) {
        allowAll?.auditDanger(danger, `${route.operationId} (${route.method} ${route.path})`, {
          ...dangerData,
          status: route.status ?? 200,
        });
      } else if (viaAllowAll && grant) {
        allowAll?.audit(grant, `${route.operationId} (${route.method} ${route.path})`, {
          operation: route.operationId,
          ...(t.kind === 'project' ? { target_project: t.id } : {}),
        });
      }
      // Only successes are stored: a failed request may be retried with the same key and run again.
      idem?.store(route.status ?? 200, result);
    } finally {
      idem?.release();
    }
    // `?fields=` projection (SPEC §17.21), uniform for every list route.
    if (fields && isList(result)) result = { ...result, items: projectFields(result.items, fields, itemFields(route)) };
    if (route.status) reply.status(route.status);
    // Single-entity responses carry their version as ETag (SPEC §17.1); lists/results have no top-level version.
    if (isVersioned(result)) reply.header('etag', etagOf(result.version));
    return result;
  }
}

/**
 * The refusal of an owner-only call (VM-1767): field-level refusals get the refused call like route-level ones; an
 * offerable call of a controller or chat session gets its owner_action card filed and named (`owner_action_request`).
 */
function ownerOnlyCard(caught: unknown, route: RouteDef, request: FastifyRequest): unknown {
  const err = withOwnerOnlyCall(
    caught,
    route.operationId,
    route.method,
    request.url,
    request.body,
    request.server.redactor,
  );
  if (!(err instanceof HttpError) || err.statusCode !== 403) return err;
  const details = err.details as (RefusedCall & { reason?: unknown }) | undefined;
  if (details?.reason !== 'owner_only') return err;
  const ifMatch = ifMatchOf(request);
  // No card for a call the API would refuse again when the owner applies it (VM-2948).
  const unversioned = unversionedWrite(route, ifMatch);
  if (unversioned) return unversioned;
  const withActor = {
    ...details,
    ...(ifMatch ? { if_match: ifMatch } : {}),
    actor: details.actor ?? actorOf(request.principal),
  };
  const card = request.server.ownerOnlyCards?.offer(
    request.principal,
    withActor,
    decodeCallContext(request.headers[CALL_CONTEXT_HEADER]),
  );
  if (!card && details.actor && !ifMatch) return err;
  return new HttpError(
    403,
    err.code,
    card
      ? `${err.message}; the owner was asked in the chat (owner_action ${card.id}): on Apply the master makes the ` +
          'call once and the result arrives as a message — do not repeat it'
      : err.message,
    { ...withActor, ...(card ? { owner_action_request: card.id } : {}) },
  );
}

/** The request a confirmation stores to execute it on approval (task VM-1035). */
function callFacts(request: FastifyRequest): CallFacts {
  const p = request.principal;
  const context = encodeCallContext(decodeCallContext(request.headers[CALL_CONTEXT_HEADER]));
  return {
    method: request.method,
    url: request.url,
    tokenId: p?.via === 'token' ? p.token.id : null,
    runId: sessionRunId(p),
    ...(context ? { callContext: context } : {}),
  };
}

function isList(value: unknown): value is { items: unknown[] } {
  return typeof value === 'object' && value !== null && Array.isArray((value as { items?: unknown }).items);
}

const itemFieldCache = new WeakMap<RouteDef, ReadonlySet<string> | undefined>();

/** Top-level field names of a list route's item schema (for `?fields=` validation). */
function itemFields(route: RouteDef): ReadonlySet<string> | undefined {
  if (itemFieldCache.has(route)) return itemFieldCache.get(route);
  let fields: ReadonlySet<string> | undefined;
  if (route.response instanceof z.ZodObject) {
    const items = (route.response.shape as Record<string, unknown>).items;
    if (items instanceof z.ZodArray && items.element instanceof z.ZodObject) {
      fields = new Set(Object.keys(items.element.shape as object));
    }
  }
  itemFieldCache.set(route, fields);
  return fields;
}

/** Adds the caller's and target's entity ids to the correlation context (logs, events; SPEC §17.9). */
function annotateRequest(principal: Principal | null, target: AccessTarget): void {
  if (principal) annotate({ actor: actorOf(principal) });
  const grant = principal?.grant;
  if (grant?.kind === 'run') annotate({ run_id: grant.run, project_id: grant.project });
  if (grant?.kind === 'node') annotate({ node_id: grant.node });
  if (target.kind === 'project') annotate({ project_id: target.id });
}

interface IdempotencyContext {
  replay?: { status: number; response: unknown };
  store(status: number, response: unknown): void;
  release(): void;
}

/**
 * `Idempotency-Key` on writes (POST, PATCH, PUT, DELETE; SPEC §17.2): replays the stored response of the same principal + key, rejects the key
 * with another request (422 `idempotency_mismatch`) or while the first request still runs (409). Undefined when the
 * header is absent or not applicable (reads, public routes, streamed bodies).
 */
function idempotencyContext(
  route: RouteDef,
  request: FastifyRequest,
  raw: { params: unknown; query: unknown; body: unknown },
  deps: RegisterDeps,
): IdempotencyContext | undefined {
  const header = request.headers['idempotency-key'];
  const repo = deps.repos.idempotency;
  // Every write (VM-2004: a PATCH, PUT or DELETE whose answer got lost is retried too), never a read.
  if (header === undefined || route.method === 'GET' || !repo || !request.principal) return undefined;
  // A streamed body (uploads, a copy into a test machine) can't be fingerprinted before the handler reads it (VM-2412).
  if (raw.body instanceof Readable) return undefined;
  const key = Array.isArray(header) ? header.join(',') : header;
  if (!IDEMPOTENCY_KEY.test(key)) {
    throw new HttpError(400, 'bad_request', 'Idempotency-Key must be 1–255 visible ASCII characters');
  }
  const principal = principalKey(request.principal);
  const fingerprint = createHash('sha256')
    .update(stableJson([route.method, route.path, raw.params ?? {}, raw.query ?? {}, raw.body ?? {}]))
    .digest('base64url');
  const stored = repo.get(principal, key);
  if (stored) {
    if (stored.fingerprint !== fingerprint) {
      throw new HttpError(422, 'idempotency_mismatch', 'Idempotency-Key was already used for a different request');
    }
    if (isSecretMarker(stored.response)) {
      throw new HttpError(
        409,
        'idempotent_secret',
        'the request with this Idempotency-Key succeeded, but its answer carried a secret and is not stored; ' +
          'create a new one (and revoke the extra one if the first answer arrives after all)',
      );
    }
    return { replay: { status: stored.status, response: stored.response }, store() {}, release() {} };
  }
  let running = inflight.get(repo);
  if (!running) inflight.set(repo, (running = new Set()));
  const slot = `${principal}\u0000${key}`;
  if (running.has(slot)) {
    throw new HttpError(409, 'conflict', 'a request with this Idempotency-Key is still in progress; retry later');
  }
  running.add(slot);
  return {
    // A secret is never stored (task VM-325): only that the key was used. A token answer sent to the owner's inbox
    // instead (VM-437) carries none and replays as usual.
    store: (status, response) =>
      repo.put(principal, key, {
        fingerprint,
        status,
        response: carriesSecret(route, response) ? SECRET_NOT_STORED : response,
      }),
    release: () => running.delete(slot),
  };
}

/** Whether a response must not be stored for replays: the route returns a secret, or it holds a token anyway. */
export function carriesSecret(route: RouteDef, response: unknown): boolean {
  if (route.returnsSecret && !(response && typeof response === 'object' && sentToInbox(response))) return true;
  return OWN_TOKEN.test(JSON.stringify(response) ?? '');
}

/** Full URL path of a registry route (for logs and tests). */
export function routeUrl(route: Pick<RouteDef, 'path'>): string {
  return API_PREFIX + route.path;
}
