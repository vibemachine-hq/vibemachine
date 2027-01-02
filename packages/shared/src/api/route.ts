import type { Deprecation } from '../deprecation.js';
import type { z } from 'zod';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/**
 * Who may call an endpoint (API.md scope letters): O = `owner`, C = `controller` (project or global),
 * C(global) = `global_controller`, R = `run` (own project only), N = `node`, `join` = a node join token,
 * `public` = no token needed.
 * Finer rules (e.g. which task actions dev vs test runs may use, "R read only") are enforced by the master.
 */
export const ROUTE_SCOPES = ['owner', 'controller', 'global_controller', 'run', 'node', 'join', 'public'] as const;
export type RouteScope = (typeof ROUTE_SCOPES)[number];

/** A single REST endpoint, as plain data. Paths are relative to `API_PREFIX` and use Fastify `:param` syntax. */
export interface RouteDef {
  method: HttpMethod;
  path: string;
  operationId: string;
  summary: string;
  tags: readonly string[];
  scopes: readonly RouteScope[];
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  response: z.ZodType;
  /** Success status code (default 200). */
  status?: number;
  /**
   * Destructive for controllers (SPEC §10, task 147): a controller token's call needs the owner's confirmation (an
   * approval inbox item answered by the owner, then the call repeated with `X-Vibem-Confirm: <item id>`). `true` =
   * always; a function decides from the request (e.g. only when a prune is not a dry run). Owners never confirm.
   */
  destructive?: true | ((input: { body: unknown; query: unknown }) => boolean);
  /**
   * Who may call it with `dry_run: true` in the body, when that is more than `scopes` (VM-3178): such a call changes
   * nothing, so these scopes alone decide, not the capability of the real call.
   */
  dryRunScopes?: readonly RouteScope[];
  /**
   * The response carries a secret (a token, a join or bootstrap line with one; task VM-325). Its body is never stored
   * for `Idempotency-Key` replays: a replay of the same key answers 409 `idempotent_secret` (create a new one; revoke
   * the extra if the first one arrived after all). A guard test checks that every POST route returning a secret field
   * has it.
   */
  returnsSecret?: true;
  /**
   * The write checks `If-Match` against the version of the entity it changes (SPEC §17.1). A write without the mark has
   * no version to check: the master refuses `If-Match` on it with 400 instead of ignoring it (VM-2948), and only marked
   * routes give their handler `ifMatch` and `expectVersion`.
   */
  ifMatch?: true;
  /** Request body limit in bytes when it differs from the server's default (messages with attachments, task 537). */
  bodyLimit?: number;
  /**
   * Deprecated (task VM-862, docs/COMPATIBILITY.md): the master answers with `Deprecation`/`Sunset` headers, OpenAPI
   * marks it, MCP says so and the CLI warns; removed no earlier than the entry says.
   */
  deprecated?: Deprecation;
}

/** Whether a call of `route` with this input needs the owner's confirmation when a controller makes it. */
export function isDestructive(route: Pick<RouteDef, 'destructive'>, input: { body: unknown; query: unknown }): boolean {
  const d = route.destructive;
  return d === true || (typeof d === 'function' && d(input));
}

/** Header carrying the approved confirmation (inbox item id) of a destructive controller call. */
export const CONFIRM_HEADER = 'x-vibem-confirm';

type RouteSpec = Omit<RouteDef, 'operationId'>;

/** Turns `{ opId: spec }` into `{ opId: spec & { operationId: opId } }`, keeping precise schema types. */
export function defineRoutes<const T extends Record<string, RouteSpec>>(
  specs: T,
): { [K in keyof T]: T[K] & { operationId: K & string } } {
  const out: Record<string, RouteDef> = {};
  for (const [operationId, spec] of Object.entries(specs)) out[operationId] = { ...spec, operationId };
  return out as { [K in keyof T]: T[K] & { operationId: K & string } };
}

/** Names of the `:params` in a path, in order. */
export function pathParamNames(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1] as string);
}

/** `/projects/:id` → `/projects/{id}` (OpenAPI path template). */
export function toOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

/** Path params of route `R` (alone: cheaper for TypeScript than the whole {@link RouteInput}). */
export type RouteParamsInput<R> = R extends { params: infer P extends z.ZodType }
  ? { params: z.input<P> }
  : { params?: never };
type InputQuery<R> = R extends { query: infer Q extends z.ZodType } ? { query?: z.input<Q> } : { query?: never };
type InputBody<R> = R extends { body: infer B extends z.ZodType }
  ? Record<string, never> extends z.input<B>
    ? { body?: z.input<B> }
    : { body: z.input<B> }
  : { body?: never };

/**
 * What a caller passes for route `R`: path params, query and body, typed from the route's schemas. Distributive over
 * `R`, so a union of routes (a generic operation id's constraint) gives one intersection per route instead of the
 * cross product of their params, queries and bodies (TS2590 "union type too complex" once the registry grew).
 */
export type RouteInput<R> = R extends unknown ? RouteParamsInput<R> & InputQuery<R> & InputBody<R> : never;

/** Parsed success response of route `R`. */
export type RouteOutput<R> = R extends { response: infer S extends z.ZodType } ? z.output<S> : never;
