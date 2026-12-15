import { EVENT_TYPES, type EventEnvelope } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { projectRestriction } from '../auth/authorize.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { PermissionService } from '../auth/permissions.js';
import type { AuthService } from '../auth/service.js';
import type { Grant, TokenService } from '../auth/tokens.js';
import { readsOtherRuns } from '../runs/read-scope.js';
import { matches, REPLAY_LIMIT, type EventBus, type EventFilter } from './bus.js';

/** Close codes (4000–4999 are application-defined). */
export const WS_CLOSE = {
  unauthorized: 4401,
  /** The client is too far behind (`since_seq` older than the replay window or the oldest kept event): reload state, reconnect without it. */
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
  auth: Pick<AuthService, 'sessionActive'> & Partial<Pick<AuthService, 'onSessionsEnded'>>;
  tokens: Pick<TokenService, 'active'>;
  repos: Pick<Repositories, 'projects' | 'runs'>;
  /** `runs.read` overrides (VM-898); without it run tokens read every run of their project, like the REST reads. */
  permissions?: PermissionService | undefined;
  pingIntervalMs?: number;
}

interface Subscription {
  filter: EventFilter;
  sinceSeq: number | undefined;
  /** Drops transcript and system-log events of runs the caller may not read; undefined = no run restriction. */
  readsRun: ((runId: string) => boolean) | undefined;
}

/** Events that carry another run's transcript or system log: subject to `runs.read` (VM-1284). */
const RUN_CONTENT_EVENTS: ReadonlySet<string> = new Set(['run.event', 'run.log']);

/**
 * The run read rule of `GET /runs/:id/transcript` and `/log` (VM-883, `assertReadsRun`) for a run token's event
 * stream (VM-1284): a run token reads every run of its project (VM-1773); an explicit `deny` or an unapproved `ask` of
 * `runs.read` leaves only its own run. Owner and controller streams stay project-wide.
 */
function runReadFilter(
  permissions: PermissionService | undefined,
  grant: Grant,
): ((runId: string) => boolean) | undefined {
  if (grant.kind !== 'run') return undefined;
  if (readsOtherRuns(permissions, grant)) return undefined;
  const self = grant.run;
  return (runId) => runId === self;
}

function allowed(event: EventEnvelope, sub: Subscription): boolean {
  if (!matches(event, sub.filter)) return false;
  if (!sub.readsRun || !RUN_CONTENT_EVENTS.has(event.type)) return true;
  // The envelope carries the run only in its payload (`{ run_id, entries | entry }`); none = not readable.
  const runId = (event.data as { run_id?: unknown } | undefined)?.run_id;
  return typeof runId === 'string' && sub.readsRun(runId);
}

function first(value: unknown): string | undefined {
  return typeof value === 'string' ? value : Array.isArray(value) ? (value[0] as string | undefined) : undefined;
}

/** Parses and authorises `?topics=&project=&since_seq=` for the caller (throws HttpError before the upgrade). */
function subscriptionFor(
  request: FastifyRequest,
  repos: EventsWsOptions['repos'],
  permissions: PermissionService | undefined,
): Subscription {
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
    readsRun: runReadFilter(permissions, grant),
  };
}

/**
 * `GET /api/v1/events` WebSocket (API.md "WebSocket events"): owner, controllers and run tokens; project-confined
 * tokens only see their project's events, and run tokens only the transcripts and system logs of runs they may read. With `since_seq`, durable events after it are replayed first, then live
 * events follow; ephemeral events (`run.event`, `node.heartbeat`) are live only and repeat the last durable seq.
 * Requires `@fastify/websocket` on the root instance (see `buildApp`).
 */
export function registerEventsWs(api: FastifyInstance, opts: EventsWsOptions): void {
  const { bus, repos, permissions } = opts;
  const pingMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
  const subs = new WeakMap<FastifyRequest, Subscription>();
  // Each open socket's login check: a sign-out closes the signed-out sockets at once (VM-2089), not at their next event.
  const rechecks = new Set<() => boolean>();
  const unlisten = opts.auth.onSessionsEnded?.(() => {
    for (const check of [...rechecks]) check();
  });
  if (unlisten) api.addHook('onClose', async () => unlisten());

  api.get(
    '/events',
    {
      websocket: true,
      // Runs before the upgrade, so failures are plain HTTP errors in the API error format.
      preValidation: async (request) => {
        subs.set(request, subscriptionFor(request, repos, permissions));
      },
    },
    (socket: WebSocket, request) => {
      const sub = subs.get(request) as Subscription;
      const principal = request.principal;
      // Recheck the original credential only. A revoked login cannot fall back to trusted-network access.
      const authenticated = (): boolean => {
        if (socket.readyState !== socket.OPEN) return false;
        try {
          if (principal?.via === 'trusted') return true;
          if (principal?.via === 'session' && opts.auth.sessionActive(principal.session.id)) return true;
          if (principal?.via === 'token' && opts.tokens.active(principal.token.id)) return true;
        } catch {
          socket.close(1011, 'authentication check failed');
          return false;
        }
        socket.close(WS_CLOSE.unauthorized, 'authentication expired or revoked');
        return false;
      };
      const send = (event: EventEnvelope): void => {
        if (socket.readyState !== socket.OPEN) return;
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(WS_CLOSE.slowConsumer, 'slow consumer; reconnect with since_seq');
          return;
        }
        socket.send(JSON.stringify(event));
      };

      // Replay and subscribe in one synchronous step: publishing is synchronous too, so nothing falls in between.
      if (!authenticated()) return;
      rechecks.add(authenticated);
      if (sub.sinceSeq !== undefined) {
        const backlog = bus.replay(sub.sinceSeq, sub.filter, REPLAY_LIMIT + 1);
        // Too far behind, or behind the oldest kept event (pruned by retention, VM-1505): the client reloads state.
        if (backlog.length > REPLAY_LIMIT || bus.pruned(sub.sinceSeq)) {
          socket.close(WS_CLOSE.resyncRequired, 'too far behind; reload state and reconnect without since_seq');
          return;
        }
        for (const event of backlog) if (allowed(event, sub)) send(event);
      }
      const unsubscribe = bus.subscribe((event) => {
        if (allowed(event, sub) && authenticated()) send(event);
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
        if (!authenticated()) return;
        alive = false;
        socket.ping();
      }, pingMs);
      ping.unref();

      socket.on('close', () => {
        rechecks.delete(authenticated);
        clearInterval(ping);
        unsubscribe();
      });
      socket.on('error', () => socket.terminate());
    },
  );
}
