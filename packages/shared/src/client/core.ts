/**
 * Typed HTTP client for the master API — the zod-free core (task 227). Method and path come from the generated
 * {@link ROUTE_MANIFEST}, so this module (and the `@vibem/shared/light` entry built on it) loads no schemas: the CLI
 * starts fast. `client.ts` adds optional zod response validation. Runtime-agnostic (Node 22, browsers): it only needs
 * a `fetch` implementation, which can be injected (tests, custom agents).
 */
import { API_PREFIX } from '../constants.js';
import type { OperationId, Routes } from '../api/routes.js';
import type { RouteInput, RouteOutput } from '../api/route.js';
import { ROUTE_MANIFEST, type RouteMeta } from '../api/manifest.js';
import { queryPairs } from '../api/query.js';
import { randomUuid } from './uuid.js';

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
  /** Parse successful responses with the route's zod schema (throws `ApiError` code `invalid_response`; full client). */
  validateResponses?: boolean;
  /**
   * `auto`: every write (POST, PATCH, PUT, DELETE) without an explicit `idempotencyKey` gets a fresh random `Idempotency-Key` (SPEC §17.2; the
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
  /** `Idempotency-Key` for writes (VM-2004: also PATCH, PUT, DELETE): retries with the same key replay the first response instead of running again. */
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
  route: Pick<RouteMeta, 'path' | 'operationId'>,
  params?: Record<string, unknown>,
  query?: Record<string, QueryValue>,
): string {
  let path = route.path;
  for (const name of [...route.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1] as string)) {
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

/** `{error: {code, message, details?}}` (API.md error format) without zod. */
function errorOf(data: unknown): { code: string; message: string; details?: unknown } | undefined {
  const e = (data as { error?: unknown } | null | undefined)?.error as Record<string, unknown> | undefined;
  if (!e || typeof e !== 'object' || typeof e.code !== 'string' || e.code === '' || typeof e.message !== 'string') {
    return undefined;
  }
  return { code: e.code, message: e.message, details: e.details };
}

/** Validates a successful response body; returns the parsed data or the issues. */
export type ResponseValidator = (
  operationId: OperationId,
  data: unknown,
) => { success: true; data: unknown } | { success: false; issues: unknown };

/** Creates a typed API client without response validation (no zod at runtime). */
export function createClientCore(options: ClientOptions, validate?: ResponseValidator): VibemClient {
  const root = apiRoot(options.baseUrl);
  const doFetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));

  const url = (operationId: OperationId, input?: { params?: unknown; query?: unknown }): string => {
    const route = ROUTE_MANIFEST[operationId];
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
    const route = ROUTE_MANIFEST[operationId];
    const headers: Record<string, string> = { accept: 'application/json', ...options.headers, ...reqOptions.headers };
    const token = typeof options.token === 'function' ? options.token() : options.token;
    if (token) headers.authorization = `Bearer ${token}`;
    if (reqOptions.ifVersion !== undefined) headers['if-match'] = `"${reqOptions.ifVersion}"`;
    const idemKey = reqOptions.idempotencyKey ?? (options.idempotencyKeys === 'auto' ? randomUuid() : undefined);
    if (route.method !== 'GET' && idemKey !== undefined) headers['idempotency-key'] = idemKey;
    const init: FetchInit = { method: route.method, headers };
    if (route.body && input.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(input.body);
    } else if (route.body && route.method !== 'GET') {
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
      const e = errorOf(data);
      if (e) throw new ApiError(res.status, e.code, e.message, e.details, operationId);
      throw new ApiError(res.status, `http_${res.status}`, res.statusText || `HTTP ${res.status}`, data, operationId);
    }
    // A `?fields=` projection returns partial items: they cannot match the full item schema.
    const projected = (input.query as { fields?: unknown } | undefined)?.fields !== undefined;
    if (validate && options.validateResponses && !projected) {
      const parsed = validate(operationId, data);
      if (!parsed.success) {
        throw new ApiError(
          res.status,
          'invalid_response',
          'response does not match schema',
          parsed.issues,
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
    (Object.keys(ROUTE_MANIFEST) as OperationId[]).map((id) => [
      id,
      (input?: object, reqOptions?: RequestOptions) => call(id, input, reqOptions),
    ]),
  ) as ClientOps;

  return { request, ops, url: url as VibemClient['url'] };
}
