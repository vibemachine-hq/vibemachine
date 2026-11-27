/**
 * `vibem-mcp` over stdio (SPEC §13.1, task 144): newline-delimited JSON-RPC on stdin/stdout, tools generated from
 * the API routes (`@vibem/shared` mcp), every call through the API with the session's token — `VIBEM_API` /
 * `VIBEM_TOKEN` (or the `vibem login` config file), so scope rules are the API's. `VIBEM_MCP_TOOLS` limits the tools
 * (`tasks,inbox,memory` groups and/or tool names). Logs go to stderr only (stdout is the protocol).
 */
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  CONFIRM_HEADER,
  MCP_PARSE_ERROR,
  mcpCallerFromScope,
  McpHandler,
  parseToolFilter,
  VERSION,
  type McpExecute,
} from '@vibem/shared';
import { createClient, type VibemClient } from '@vibem/shared/light';
import { loadSettings } from './settings.js';
import type { CliIO } from './io.js';

/** The handler for one stdio session (exported for tests: `execute` against a fake client). */
export function mcpHandlerFor(client: VibemClient, env: CliIO['env']): McpHandler {
  const ops = client.ops as unknown as Record<string, (input: unknown, opts?: unknown) => Promise<unknown>>;
  const execute: McpExecute = (operationId, input, extra) => {
    const call = ops[operationId];
    if (!call) return Promise.reject(new Error(`unknown operation ${operationId}`));
    // One idempotency key per tool call: the client's own retries never duplicate a POST.
    return call(input, {
      idempotencyKey: randomUUID(),
      ...(extra?.confirm ? { headers: { [CONFIRM_HEADER]: extra.confirm } } : {}),
    });
  };
  return new McpHandler({
    execute,
    filter: parseToolFilter(env.VIBEM_MCP_TOOLS),
    // List only the tools the session's token may call (asked once, at the first tools/list).
    resolveCaller: async () => {
      const me = (await client.ops.getAuthMe({})) as { scope: string | null };
      return mcpCallerFromScope(me.scope);
    },
    version: VERSION,
  });
}

/** Runs the stdio loop until stdin closes. */
export async function runStdioMcp(io: CliIO, input: NodeJS.ReadableStream, write: (s: string) => void): Promise<void> {
  const settings = await loadSettings(io);
  if (!settings.token) io.err('vibem-mcp: no token (set VIBEM_TOKEN or run `vibem login`); calls will fail with 401');
  const client = createClient({
    baseUrl: settings.api,
    ...(settings.token ? { token: settings.token } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
    headers: { 'user-agent': 'vibem-mcp' },
  });
  const handler = mcpHandlerFor(client, io.env);
  const rl = createInterface({ input, crlfDelay: Infinity });
  const pending: Promise<void>[] = [];
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write(`${JSON.stringify(MCP_PARSE_ERROR)}\n`);
      continue;
    }
    // Calls run concurrently (a slow call must not block pings); answers are written as they finish.
    const p = handler.handle(msg).then((res) => {
      if (res) write(`${JSON.stringify(res)}\n`);
    });
    pending.push(p);
  }
  await Promise.all(pending);
}
