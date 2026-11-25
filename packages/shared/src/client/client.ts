/**
 * Typed HTTP client for the master API, derived from the route registry. Runtime-agnostic (Node 22, browsers):
 * it only needs a `fetch` implementation, which can be injected (tests, custom agents).
 */
import { API_PREFIX } from '../constants.js';
import { routes, type OperationId, type Routes } from '../api/routes.js';
import { pathParamNames, type RouteDef, type RouteInput, type RouteOutput } from '../api/route.js';
import { ApiErrorBody } from '../schemas/error.js';
import { queryPairs } from '../api/list.js';

/** Minimal response shape the client needs (satisfied by the WHATWG `Response`). */
export interface FetchResponseLike {
  status: number;
  ok: boolean;
  statusText: string;
  text(): Promise<string>;
}

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  credentials?: 'include' | 'same-origin' | 'omit';
}

/** Minimal `fetch` signature (satisfied by `globalThis.fetch`). */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export interface ClientOptions {
  /**
   * Master origin (`http://localhost:3100`), API root (`http://localhost:3100/api/v1`), or `''` for same-origin
   * relative requests (web UI).
   */
  baseUrl: string;
  /** Bearer token (`VIBEM_TOKEN`), or a getter called per request. */
  token?: string | (() => string | undefined);
  fetch?: FetchLike;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Send cookies (web UI owner session). */
  credentials?: FetchInit['credentials'];
  /** Parse successful responses with the route's zod schema (throws `ApiError` code `invalid_response`). */
  validateResponses?: boolean;
  /**
   * `auto`: every POST without an explicit `idempotencyKey` gets a fresh random `Idempotency-Key` (SPEC §17.2; the
   * CLI and MCP use one key per invocation so their own retries never duplicate).
   */
  idempotencyKeys?: 'auto';
}

/** Error raised for non-2xx responses (from the API error format), network failures and invalid responses. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    /** HTTP status; 0 when the request never got a response. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly operationId?: string,
  ) {
    super(message);
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Sends `If-Match: "<n>"` — the write fails with `409 version_conflict` if the entity changed (SPEC §17.1). */
  ifVersion?: number;
  /** `Idempotency-Key` for POST: retries with the same key replay the first response instead of running again. */
  idempotencyKey?: string;
}

type InputArgs<K extends OperationId> =
  Record<string, never> extends RouteInput<Routes[K]>
    ? [input?: RouteInput<Routes[K]>, options?: RequestOptions]
    : [input: RouteInput<Routes[K]>, options?: RequestOptions];

export type RequestFn = <K extends OperationId>(
  operationId: K,
  ...args: InputArgs<K>
) => Promise<RouteOutput<Routes[K]>>;

/** One method per operation id: `client.ops.getProject({ params: { id } })`. */
export type ClientOps = {
  [K in OperationId]: (...args: InputArgs<K>) => Promise<RouteOutput<Routes[K]>>;
};

export interface VibemClient {
  request: RequestFn;
  ops: ClientOps;
  /** Builds the URL of an operation (exposed for links and tests). */
  url<K extends OperationId>(operationId: K, input?: Pick<RouteInput<Routes[K]>, 'params' | 'query'>): string;
}

type QueryScalar = string | number | boolean;
type QueryValue = QueryScalar | null | undefined | ReadonlyArray<QueryScalar> | { readonly [key: string]: QueryValue };

function apiRoot(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed.endsWith(API_PREFIX) ? trimmed : trimmed + API_PREFIX;
}

/**
 * Fills `:params` (URL-encoded) and appends the query string (skipping undefined/null, repeating arrays, nested
 * objects in bracket form: `filter[status][ne]=done`).
 */
export function buildPath(
  route: RouteDef,
  params?: Record<string, unknown>,
  query?: Record<string, QueryValue>,
): string {
  let path = route.path;
  for (const name of pathParamNames(route.path)) {
    const value = params?.[name];
    if (value === undefined || value === null || value === '') {
      throw new ApiError(0, 'bad_request', `missing path parameter "${name}" for ${route.operationId}`);
    }
    path = path.replace(`:${name}`, encodeURIComponent(String(value)));
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query ?? {})) {
    for (const [k, v] of queryPairs(key, value)) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.length > 0 ? `${path}?${parts.join('&')}` : path;
}

function parseJson(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Creates a typed API client. */
export function createClient(options: ClientOptions): VibemClient {
  const root = apiRoot(options.baseUrl);
  const doFetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));

  const url = (operationId: OperationId, input?: { params?: unknown; query?: unknown }): string => {
    const route: RouteDef = routes[operationId];
    return (
      root +
      buildPath(
        route,
        input?.params as Record<string, unknown> | undefined,
        input?.query as Record<string, QueryValue> | undefined,
      )
    );
  };

  const call = async (
    operationId: OperationId,
    input: { params?: unknown; query?: unknown; body?: unknown } = {},
    reqOptions: RequestOptions = {},
  ): Promise<unknown> => {
    const route: RouteDef = routes[operationId];
    const headers: Record<string, string> = { accept: 'application/json', ...options.headers, ...reqOptions.headers };
    const token = typeof options.token === 'function' ? options.token() : options.token;
    if (token) headers.authorization = `Bearer ${token}`;
    if (reqOptions.ifVersion !== undefined) headers['if-match'] = `"${reqOptions.ifVersion}"`;
    const idemKey =
      reqOptions.idempotencyKey ?? (options.idempotencyKeys === 'auto' ? globalThis.crypto.randomUUID() : undefined);
    if (route.method === 'POST' && idemKey !== undefined) headers['idempotency-key'] = idemKey;
    const init: FetchInit = { method: route.method, headers };
    if (route.body !== undefined && input.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(input.body);
    } else if (route.body !== undefined && route.method !== 'GET') {
      // Action endpoints with an all-optional body: send an empty object so the server sees valid JSON.
      headers['content-type'] = 'application/json';
      init.body = '{}';
    }
    if (reqOptions.signal) init.signal = reqOptions.signal;
    if (options.credentials) init.credentials = options.credentials;

    let res: FetchResponseLike;
    try {
      res = await doFetch(url(operationId, input), init);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new ApiError(0, 'network_error', message, undefined, operationId);
    }
    const data = parseJson(await res.text());
    if (!res.ok) {
      const parsed = ApiErrorBody.safeParse(data);
      if (parsed.success) {
        const { code, message, details } = parsed.data.error;
        throw new ApiError(res.status, code, message, details, operationId);
      }
      throw new ApiError(res.status, `http_${res.status}`, res.statusText || `HTTP ${res.status}`, data, operationId);
    }
    // A `?fields=` projection returns partial items: they cannot match the full item schema.
    const projected = (input.query as { fields?: unknown } | undefined)?.fields !== undefined;
    if (options.validateResponses && !projected) {
      const parsed = route.response.safeParse(data);
      if (!parsed.success) {
        throw new ApiError(
          res.status,
          'invalid_response',
          'response does not match schema',
          parsed.error.issues,
          operationId,
        );
      }
      return parsed.data;
    }
    return data;
  };

  const request = ((operationId: OperationId, input?: object, reqOptions?: RequestOptions) =>
    call(operationId, input, reqOptions)) as RequestFn;

  const ops = Object.fromEntries(
    (Object.keys(routes) as OperationId[]).map((id) => [
      id,
      (input?: object, reqOptions?: RequestOptions) => call(id, input, reqOptions),
    ]),
  ) as ClientOps;

  return { request, ops, url: url as VibemClient['url'] };
}
