import { EVENT_TYPES, type EventEnvelope } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { projectRestriction } from '../auth/authorize.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { matches, REPLAY_LIMIT, type EventBus, type EventFilter } from './bus.js';

/** Close codes (4000–4999 are application-defined). */
export const WS_CLOSE = {
  /** The client is too far behind (`since_seq` older than the replay window): reload state, reconnect without it. */
  resyncRequired: 4410,
  /** Send buffer overflow: reconnect with `since_seq` of the last event received. */
  slowConsumer: 1013,
} as const;

/** Send-buffer size above which a subscriber is dropped (it can resume). */
export const MAX_BUFFERED_BYTES = 1024 * 1024;
export const PING_INTERVAL_MS = 30_000;

/** Topics that match at least one event type: a type or a type prefix (`task`, `run`, …). */
const KNOWN_TOPICS = new Set<string>([...EVENT_TYPES, ...EVENT_TYPES.map((t) => t.split('.')[0] as string)]);

export interface EventsWsOptions {
  bus: EventBus;
  repos: Pick<Repositories, 'projects'>;
  pingIntervalMs?: number;
}

interface Subscription {
  filter: EventFilter;
  sinceSeq: number | undefined;
}

function first(value: unknown): string | undefined {
  return typeof value === 'string' ? value : Array.isArray(value) ? (value[0] as string | undefined) : undefined;
}

/** Parses and authorises `?topics=&project=&since_seq=` for the caller (throws HttpError before the upgrade). */
function subscriptionFor(request: FastifyRequest, repos: EventsWsOptions['repos']): Subscription {
  const grant = request.principal?.grant;
  if (!grant) {
    throw new HttpError(
      401,
      'unauthorized',
      request.invalidToken ? 'invalid or expired API token' : 'authentication required',
    );
  }
  if (grant.kind === 'node' || grant.kind === 'join') {
    throw new HttpError(403, 'forbidden', `this endpoint is not available to ${grant.kind} tokens`);
  }
  const query = (request.query ?? {}) as Record<string, unknown>;
  const topics = (first(query.topics) ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const unknown = topics.filter((t) => !KNOWN_TOPICS.has(t));
  if (unknown.length > 0) throw HttpError.badRequest('unknown topics', { topics: unknown });

  const since = first(query.since_seq);
  if (since !== undefined && !/^\d+$/.test(since)) throw HttpError.badRequest('since_seq must be an integer >= 0');

  const own = projectRestriction(grant);
  let projects: string[] | undefined = own === null ? undefined : [own];
  const ref = first(query.project);
  if (ref) {
    const project = repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    if (own !== null && project.id !== own) {
      throw new HttpError(403, 'forbidden', 'this token is confined to another project');
    }
    projects = [project.id];
  }
  return {
    filter: { ...(topics.length ? { topics } : {}), ...(projects ? { projects } : {}) },
    sinceSeq: since === undefined ? undefined : Number(since),
  };
}

/**
 * `GET /api/v1/events` WebSocket (API.md "WebSocket events"): owner, controllers and run tokens; project-confined
 * tokens only see their project's events. With `since_seq`, durable events after it are replayed first, then live
 * events follow; ephemeral events (`run.event`, `node.heartbeat`) are live only and repeat the last durable seq.
 * Requires `@fastify/websocket` on the root instance (see `buildApp`).
 */
export function registerEventsWs(api: FastifyInstance, opts: EventsWsOptions): void {
  const { bus, repos } = opts;
  const pingMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
  const subs = new WeakMap<FastifyRequest, Subscription>();

  api.get(
    '/events',
    {
      websocket: true,
      // Runs before the upgrade, so failures are plain HTTP errors in the API error format.
      preValidation: async (request) => {
        subs.set(request, subscriptionFor(request, repos));
      },
    },
    (socket: WebSocket, request) => {
      const sub = subs.get(request) as Subscription;
      const send = (event: EventEnvelope): void => {
        if (socket.readyState !== socket.OPEN) return;
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(WS_CLOSE.slowConsumer, 'slow consumer; reconnect with since_seq');
          return;
        }
        socket.send(JSON.stringify(event));
      };

      // Replay and subscribe in one synchronous step: publishing is synchronous too, so nothing falls in between.
      if (sub.sinceSeq !== undefined) {
        const backlog = bus.replay(sub.sinceSeq, sub.filter, REPLAY_LIMIT + 1);
        if (backlog.length > REPLAY_LIMIT) {
          socket.close(WS_CLOSE.resyncRequired, 'too far behind; reload state and reconnect without since_seq');
          return;
        }
        for (const event of backlog) send(event);
      }
      const unsubscribe = bus.subscribe((event) => {
        if (matches(event, sub.filter)) send(event);
      });

      let alive = true;
      socket.on('pong', () => {
        alive = true;
      });
      const ping = setInterval(() => {
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, pingMs);
      ping.unref();

      socket.on('close', () => {
        clearInterval(ping);
        unsubscribe();
      });
      socket.on('error', () => socket.terminate());
    },
  );
}
