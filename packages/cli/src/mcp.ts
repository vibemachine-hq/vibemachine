/**
 * `vibem-mcp` over stdio (SPEC §13.1, task 144): newline-delimited JSON-RPC on stdin/stdout, tools generated from
 * the API routes (`@vibem/shared` mcp), every call through the API with the session's token — `VIBEM_API` /
 * `VIBEM_TOKEN` (or the `vibem login` config file), so scope rules are the API's. `VIBEM_MCP_TOOLS` limits the tools
 * (`tasks,inbox,memory` groups and/or tool names). Logs go to stderr only (stdout is the protocol). Message tools
 * (`input_run`, `steer_run`, `say_project_controller`, `say_global_controller`, `start_chat`) and `add_task_attachments`
 * (task VM-149) also take local files as
 * `body.attachments: [{path}]` (task 551): read here and sent as `{name, mime, data}` like the web composers.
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
  type McpTool,
} from '@vibem/shared';
import { createClient, type VibemClient } from '@vibem/shared/light';
import { readAttachments } from './attachments.js';
import { loadSettings } from './settings.js';
import type { CliIO } from './io.js';

type JsonSchema = Record<string, unknown> & { properties?: Record<string, JsonSchema>; items?: JsonSchema };

const PATH_ATTACHMENT: JsonSchema = {
  type: 'object',
  properties: { path: { type: 'string', minLength: 1, description: 'a local file, read by vibem-mcp' } },
  required: ['path'],
  additionalProperties: false,
};

/** Message tools (a `body.attachments` array): items may also be `{path}` of a local file (task 551). */
export function withPathAttachments(tool: McpTool): McpTool {
  const schema = tool.inputSchema as JsonSchema;
  const body = schema.properties?.body;
  const list = body?.properties?.attachments;
  if (!body || !list?.items) return tool;
  const attachments: JsonSchema = {
    ...list,
    description:
      'Files for the agent: {path} of a local file, or {name, mime, data} with the bytes as base64; images (png, jpeg, gif, webp) reach it as images',
    items: { anyOf: [PATH_ATTACHMENT, list.items] },
  };
  return {
    ...tool,
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        body: { ...body, properties: { ...body.properties, attachments } },
      },
    },
  };
}

/** `{path}` attachments of a call's body read from disk into `{name, mime, data}` (others pass unchanged). */
export async function resolvePathAttachments<T extends { body?: unknown }>(
  input: T,
  files: Pick<CliIO, 'readBytes'>,
): Promise<T> {
  const body = input.body as { attachments?: unknown } | undefined;
  if (!body || !Array.isArray(body.attachments)) return input;
  const items = body.attachments as unknown[];
  const isPath = (a: unknown): a is { path: string } =>
    typeof a === 'object' && a !== null && typeof (a as { path?: unknown }).path === 'string';
  if (!items.some(isPath)) return input;
  const read = await readAttachments(
    files,
    items.filter(isPath).map((a) => a.path),
  );
  let i = 0;
  const attachments = items.map((a) => (isPath(a) ? read[i++] : a));
  return { ...input, body: { ...body, attachments } };
}

/** The handler for one stdio session (exported for tests: `execute` against a fake client). */
export function mcpHandlerFor(
  client: VibemClient,
  env: CliIO['env'],
  files: Pick<CliIO, 'readBytes'> = {},
): McpHandler {
  const ops = client.ops as unknown as Record<string, (input: unknown, opts?: unknown) => Promise<unknown>>;
  const execute: McpExecute = async (operationId, raw, extra) => {
    const call = ops[operationId];
    if (!call) throw new Error(`unknown operation ${operationId}`);
    const input = await resolvePathAttachments(raw, files);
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
    // Under controllers.allow_all or danger mode also the owner-only tools they open (VM-812; the API still decides).
    resolveCaller: async () => {
      const me = (await client.ops.getAuthMe({})) as {
        scope: string | null;
        opens?: { allow_all: boolean; danger_mode: boolean };
      };
      const caller = mcpCallerFromScope(me.scope);
      if (!caller) return undefined;
      return {
        caller,
        ...(me.opens?.allow_all ? { allowAll: true } : {}),
        ...(me.opens?.danger_mode ? { dangerMode: true } : {}),
      };
    },
    version: VERSION,
    adaptTool: withPathAttachments,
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
  const handler = mcpHandlerFor(client, io.env, io);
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
