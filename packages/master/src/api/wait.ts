/**
 * `POST /wait` (task VM-809): waits server-side, at most `WAIT_MAX_S` per call, until a run ends, a node is online, a
 * provisioning session or step gets somewhere, a job ends or an artifact appears — the MCP `wait_for` tool for
 * sessions without a shell. Each check reads the resource through the API itself with the caller's credentials (as
 * vibem-mcp does), so who may wait for what is exactly who may read it.
 */
import { ApiError, routes, WAIT_DEFAULT_S, waitFor, type WaitSpec } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { HttpError } from '../errors.js';
import { registerRoute, type RegisterDeps } from './register.js';
import { clientFor } from './vibem-mcp.js';

/** Server-side poll interval: the reads are in-process, so a little faster than the CLI's. */
export const SERVER_WAIT_INTERVAL = { min: 500, max: 5000 } as const;

export interface WaitRouteOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

export function registerWaitRoutes(api: FastifyInstance, deps: RegisterDeps, opts: WaitRouteOptions = {}): void {
  registerRoute(api, routes.waitFor, deps, async ({ body, request, reply }) => {
    const client = clientFor(api, request);
    const ops = client.ops as unknown as Record<string, (input: unknown) => Promise<unknown>>;
    const { timeout_s, ...spec } = body;
    // The wait ends early when the caller hangs up (the response closes before it was sent).
    const gone = new AbortController();
    const onClose = () => gone.abort();
    reply.raw.once('close', onClose);
    try {
      const result = await waitFor(spec as WaitSpec, {
        fetch: (operationId, input) => ops[operationId]!(input),
        sleep: opts.sleep ?? realSleep,
        now: opts.now ?? Date.now,
        timeoutMs: (timeout_s ?? WAIT_DEFAULT_S) * 1000,
        interval: SERVER_WAIT_INTERVAL,
        signal: gone.signal,
      });
      return { ...result, item: (result.item ?? null) as Record<string, unknown> | null };
    } catch (err) {
      // A read the caller may not make (or of a missing object) answers as that read would.
      if (err instanceof ApiError && err.status >= 400) {
        throw new HttpError(err.status, err.code as never, err.message, err.details);
      }
      throw err;
    } finally {
      reply.raw.off('close', onClose);
    }
  });
}
