/**
 * `vibem-mcp` over Streamable HTTP (SPEC §13.1, task 144): `POST /api/v1/vibem-mcp` takes a JSON-RPC message (or a
 * batch) and answers with `application/json` (no SSE stream: tools only, every answer is immediate). `/api/v1/mcp`
 * is the MCP catalog API, hence the name. The caller must be authenticated like any API call (owner token or session,
 * controller tokens); each tool call is replayed through the API itself (`inject`) with the caller's own
 * credentials, IP and host, so authorization, guards, audit and idempotency are exactly the API's.
 */
import { randomUUID } from 'node:crypto';
import {
  CONFIRM_HEADER,
  createClient,
  MCP_PARSE_ERROR,
  mcpCallerFromScope,
  McpHandler,
  parseToolFilter,
  routes,
  VERSION,
} from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../errors.js';

export const VIBEM_MCP_PATH = '/vibem-mcp';

/** Headers an in-process call carries over: the caller's credentials, origin and address. */
const FORWARD = ['authorization', 'cookie', 'origin', 'host', 'x-forwarded-for', 'x-forwarded-proto'] as const;

export function clientFor(api: FastifyInstance, request: FastifyRequest) {
  const headers: Record<string, string> = { 'user-agent': 'vibem-mcp-http' };
  for (const h of FORWARD) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  return createClient({
    baseUrl: 'http://vibem.internal',
    headers,
    fetch: async (url, init) => {
      const u = new URL(url);
      const res = await api.inject({
        method: init.method as 'GET',
        url: `${u.pathname}${u.search}`,
        headers: { ...headers, ...init.headers, host: headers.host ?? u.host },
        remoteAddress: request.ip,
        ...(init.body !== undefined ? { payload: init.body } : {}),
      });
      return {
        status: res.statusCode,
        ok: res.statusCode < 400,
        statusText: res.statusMessage,
        text: async () => res.body,
      };
    },
  });
}

/** Marks a body that is not valid JSON: answered with a JSON-RPC parse error instead of the REST 400. */
const UNPARSABLE = Symbol('unparsable');

export async function registerVibemMcp(api: FastifyInstance, opts: { tools?: string } = {}): Promise<void> {
  const filter = parseToolFilter(opts.tools);
  await api.register(async (scope) => registerIn(scope, filter));
}

function registerIn(api: FastifyInstance, filter: ReturnType<typeof parseToolFilter>): void {
  api.removeContentTypeParser('application/json');
  api.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(null, UNPARSABLE);
    }
  });
  api.post(VIBEM_MCP_PATH, async (request, reply) => {
    if (!request.principal) {
      throw new HttpError(401, 'unauthorized', 'authentication required');
    }
    // tools/list shows only what this token may call (owner / controller / global controller / run).
    const caller = mcpCallerFromScope(request.principal.scope);
    if (!caller) {
      throw new HttpError(403, 'forbidden', `vibem-mcp is not available to ${request.principal.grant.kind} tokens`);
    }
    const client = clientFor(api, request);
    const ops = client.ops as unknown as Record<string, (input: unknown, o?: unknown) => Promise<unknown>>;
    // Under controllers.allow_all the owner-only tools it opens are listed too (task VM-290).
    const allowAll = request.server.allowAll?.active(request.principal.grant) ?? false;
    // Under danger mode the global controller's list has every owner-only tool danger mode opens (task VM-472).
    const dangerMode = request.server.allowAll?.dangerMode(request.principal.grant) ?? false;
    const handler = new McpHandler({
      filter: { ...filter, caller, ...(allowAll ? { allowAll } : {}), ...(dangerMode ? { dangerMode } : {}) },
      version: VERSION,
      execute: (operationId, input, extra) => {
        if (!(operationId in routes)) return Promise.reject(new Error(`unknown operation ${operationId}`));
        return ops[operationId]!(input, {
          idempotencyKey: randomUUID(),
          ...(extra?.confirm ? { headers: { [CONFIRM_HEADER]: extra.confirm } } : {}),
        });
      },
    });
    if (request.body === UNPARSABLE) return reply.header('content-type', 'application/json').send(MCP_PARSE_ERROR);
    const res = await handler.handle(request.body);
    if (res === null) return reply.code(202).send();
    return reply.header('content-type', 'application/json').send(res);
  });
  // No server-initiated stream (tools only): GET answers 405 as the Streamable HTTP transport allows.
  api.get(VIBEM_MCP_PATH, async (_request, reply) => reply.code(405).header('allow', 'POST').send());
}
