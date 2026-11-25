/**
 * Correlation context (SPEC §17.9): request id, W3C trace context and the entities a piece of work concerns. It
 * lives in AsyncLocalStorage for the duration of a request (or a background job), so log lines (pino mixin) and
 * events (EventBus) pick it up without threading it through every call.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

export interface Correlation {
  request_id?: string;
  /** 32 lowercase hex chars (W3C trace-id). */
  trace_id?: string;
  /** 16 hex chars: this process's span for the request. */
  span_id?: string;
  /** Span of the caller (from an incoming `traceparent`). */
  parent_span_id?: string;
  /** `traceparent` flags byte (`01` = sampled). */
  trace_flags?: string;
  project_id?: string;
  task_id?: string;
  run_id?: string;
  node_id?: string;
  /** Who acts (`owner`, `controller:<id>`, `run:<id>`, …): entity history and audit (SPEC §17.18). */
  actor?: string;
}

const storage = new AsyncLocalStorage<Correlation>();

/** The current context (a live object: `annotate` adds to it), or undefined outside any. */
export function currentCorrelation(): Correlation | undefined {
  return storage.getStore();
}

/** Runs `fn` with a context (nested contexts inherit the outer fields unless overridden). */
export function withCorrelation<T>(ctx: Correlation, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...ctx }, fn);
}

/** Adds entity ids to the current context (first writer wins for each field; undefined values are ignored). */
export function annotate(fields: Pick<Correlation, 'project_id' | 'task_id' | 'run_id' | 'node_id' | 'actor'>): void {
  const store = storage.getStore();
  if (!store) return;
  for (const [k, v] of Object.entries(fields) as [keyof Correlation, string | undefined][]) {
    if (v && store[k] === undefined) store[k] = v;
  }
}

/** Entity fields of the current context for log lines (request/trace ids come from the request logger). */
export function logFields(): Record<string, string> {
  const store = storage.getStore();
  if (!store) return {};
  const out: Record<string, string> = {};
  for (const k of ['project_id', 'task_id', 'run_id', 'node_id'] as const) {
    const v = store[k];
    if (v) out[k] = v;
  }
  return out;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const newTraceId = () => randomBytes(16).toString('hex');
export const newSpanId = () => randomBytes(8).toString('hex');

/** Parses a W3C `traceparent` (version 00); all-zero ids are invalid → undefined. */
export function parseTraceparent(
  header: string | string[] | undefined,
): { trace_id: string; parent_span_id: string; trace_flags: string } | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  const m = value ? TRACEPARENT.exec(value.trim().toLowerCase()) : null;
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined;
  return { trace_id: m[1]!, parent_span_id: m[2]!, trace_flags: m[3]! };
}

export function formatTraceparent(ctx: Pick<Correlation, 'trace_id' | 'span_id' | 'trace_flags'>): string {
  return `00-${ctx.trace_id}-${ctx.span_id}-${ctx.trace_flags ?? '01'}`;
}

/** Request id: a well-formed incoming `X-Request-Id` is kept (end-to-end correlation), otherwise a new one. */
export function requestIdFrom(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  return value && REQUEST_ID.test(value) ? value : `req-${randomBytes(8).toString('hex')}`;
}

/** Correlation of an incoming request (new span, trace continued from `traceparent` when valid). */
export function correlationFromHeaders(headers: Record<string, string | string[] | undefined>): Correlation {
  const parent = parseTraceparent(headers.traceparent);
  return {
    request_id: requestIdFrom(headers['x-request-id']),
    trace_id: parent?.trace_id ?? newTraceId(),
    span_id: newSpanId(),
    trace_flags: parent?.trace_flags ?? '01',
    ...(parent ? { parent_span_id: parent.parent_span_id } : {}),
  };
}
