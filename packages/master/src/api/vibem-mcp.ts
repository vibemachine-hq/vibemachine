/**
 * `vibem-mcp` over Streamable HTTP (SPEC §13.1, task 144): `POST /api/v1/vibem-mcp` takes a JSON-RPC message (or a
 * batch) and answers with `application/json` (no SSE stream: tools only, every answer is immediate). `/api/v1/mcp`
 * is the MCP catalog API, hence the name. The caller must be authenticated like any API call (owner token or session,
 * controller tokens); each tool call is replayed through the API itself (`inject`) with the caller's own
 * credentials, IP and host, so authorization, guards, audit and idempotency are exactly the API's.
 */
import { randomUUID } from 'node:crypto';
import { createClient, mcpCallerFromScope, McpHandler, parseToolFilter, routes, VERSION } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError } from '../errors.js';

export const VIBEM_MCP_PATH = '/vibem-mcp';

const FORWARD = ['authorization', 'cookie', 'origin', 'host', 'x-forwarded-for', 'x-forwarded-proto'] as const;

function clientFor(api: FastifyInstance, request: FastifyRequest) {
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

export function registerVibemMcp(api: FastifyInstance, opts: { tools?: string } = {}): void {
  const filter = parseToolFilter(opts.tools);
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
    const handler = new McpHandler({
      filter: { ...filter, caller },
      version: VERSION,
      execute: (operationId, input) => {
        if (!(operationId in routes)) return Promise.reject(new Error(`unknown operation ${operationId}`));
        return ops[operationId]!(input, { idempotencyKey: randomUUID() });
      },
    });
    const res = await handler.handle(request.body);
    if (res === null) return reply.code(202).send();
    return reply.header('content-type', 'application/json').send(res);
  });
  // No server-initiated stream (tools only): GET answers 405 as the Streamable HTTP transport allows.
  api.get(VIBEM_MCP_PATH, async (_request, reply) => reply.code(405).header('allow', 'POST').send());
}
