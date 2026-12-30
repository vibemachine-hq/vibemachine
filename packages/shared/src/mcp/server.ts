/**
 * The JSON-RPC side of `vibem-mcp` (MCP 2025-06-18, tools only): `initialize`, `ping`, `tools/list`, `tools/call` and
 * notifications. Transport-agnostic: the stdio bin feeds it lines, the master's Streamable HTTP endpoint feeds it
 * POST bodies. A tool call runs the operation through `execute` (the normal API client with the caller's token); API
 * errors become tool results with `isError` so the model sees the message (scope refusals included).
 */
import { CALL_CONTEXT_HEADER, encodeCallContext } from '../api/call-context.js';
import { CONFIRM_HEADER } from '../api/route.js';
import { codeChangeHint, taskRoute, taskRouteText, type TaskTypeRouting } from '../format/task-route.js';
import { mcpTools, toCallInput, type McpCaller, type McpTool, type McpToolFilter } from './tools.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export type McpExecute = (
  operationId: McpTool['operationId'],
  input: ReturnType<typeof toCallInput>,
  /**
   * `confirm` of a destructive tool (task 147): sent as the `X-Vibem-Confirm` header. `why` and `tool` of a write
   * (task VM-1767): sent as the call context an owner_action card shows — see {@link mcpCallHeaders}.
   */
  extra?: { confirm?: string; why?: string; tool?: string },
) => Promise<unknown>;

/** The request headers of a tool call's `extra`: the approval (task 147) and the call context (VM-1767). */
export function mcpCallHeaders(extra?: { confirm?: string; why?: string; tool?: string }): Record<string, string> {
  const context = extra?.why || extra?.tool ? encodeCallContext({ why: extra.why, title: extra.tool }) : undefined;
  return {
    ...(extra?.confirm ? { [CONFIRM_HEADER]: extra.confirm } : {}),
    ...(context ? { [CALL_CONTEXT_HEADER]: context } : {}),
  };
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

/** JSON-RPC parse error (-32700) for a message that is not valid JSON (stdio line or HTTP body). */
export const MCP_PARSE_ERROR: JsonRpcResponse = {
  jsonrpc: '2.0',
  id: null,
  error: { code: -32700, message: 'parse error' },
};

const MAX_DETAIL_CHARS = 600;

/**
 * The mode that takes a created task's type, or an updated one's new type (VM-1596/VM-1618), as the CLI prints it:
 * `mode: research → research run: writes only …` plus the code-change hint of a side-mode type. Read from the project's
 * effective config with the caller's token; null when it is no such call or the config cannot be read.
 */
async function taskRouteNote(
  tool: McpTool,
  input: ReturnType<typeof toCallInput>,
  result: unknown,
  execute: McpExecute,
): Promise<string | null> {
  const retyped =
    tool.operationId === 'updateTask' && (input.body as { type?: unknown } | undefined)?.type !== undefined;
  if (tool.operationId !== 'createTask' && !retyped) return null;
  const t = result as {
    project_id?: unknown;
    type?: unknown;
    title?: unknown;
    description?: unknown;
    acceptance?: unknown;
  };
  if (typeof t?.project_id !== 'string' || typeof t.type !== 'string') return null;
  try {
    const doc = (await execute('getProjectConfig', { params: { id: t.project_id }, query: { effective: '1' } })) as {
      effective?: { task_types?: Record<string, Partial<TaskTypeRouting>> };
    };
    const route = taskRoute(t.type, doc?.effective?.task_types);
    const text = [t.title, t.description, ...(Array.isArray(t.acceptance) ? t.acceptance : [])]
      .filter((x) => typeof x === 'string')
      .join('\n');
    const hint = codeChangeHint(t.type, text, route);
    return [`mode: ${taskRouteText(t.type, route)}`, ...(hint ? [hint] : [])].join('\n');
  } catch {
    return null;
  }
}

/**
 * The API error's `details` in one compact line, so the model can fix its call (task 351): validation issues
 * (`[{path, message}]`) as `body.title: expected string; body.x: unknown key`, anything else as compact JSON.
 */
export function formatErrorDetails(details: unknown): string {
  if (details === undefined || details === null) return '';
  let text: string;
  if (Array.isArray(details)) {
    text = details
      .map((d) => {
        const item = d as { path?: unknown; message?: unknown } | null;
        if (item && typeof item === 'object' && typeof item.message === 'string') {
          const path = Array.isArray(item.path) ? item.path.join('.') : typeof item.path === 'string' ? item.path : '';
          const message = item.message.replace(/^Invalid input: /, '');
          return path ? `${path}: ${message}` : message;
        }
        return JSON.stringify(d);
      })
      .join('; ');
  } else if (typeof details === 'object') {
    text = Object.keys(details).length ? JSON.stringify(details) : '';
  } else {
    text = String(details);
  }
  return text.length > MAX_DETAIL_CHARS ? `${text.slice(0, MAX_DETAIL_CHARS - 1)}…` : text;
}

/**
 * Server instructions (VM-812, ≤ 4096 characters: clients cut longer ones). Claude Code defers MCP tools behind tool
 * search, so they name the tools and the words to search for; they follow the primary-interface decision (VM-801:
 * the vibem CLI for reads and operations, these tools for long structured writes and sessions without a shell).
 */
export const MCP_INSTRUCTIONS = [
  'vibem-mcp: the VibeMachine API (projects, tasks, milestones, inbox, memory, runs, nodes, config) as tools.',
  'With a shell, the `vibem` CLI is the primary interface: reads, lists, waits and operations (`vibem --help`, ' +
    '`vibem <group> --help`). Use these tools for long structured writes, where quoting markdown in a shell ' +
    'breaks, and when there is no shell.',
  'Writes: create_task, update_task, bulk_tasks (many tasks in one call), add_task_attachments; create_memory, ' +
    'update_memory; create_inbox_item (approvals and questions to the owner: one question per item, related ones share a group), answer_inbox_item, add_inbox_message. ' +
    'Runs: push_run (save committed work), raise_run_guard.',
  'Reads (when listed): get_task, list_tasks, get_next_task, list_memory, list_inbox, get_run, list_runs. ' +
    'Waits: wait_for {kind: run|node|provision|job|artifact} answers when reached or after timeout_s (≤ 120 s; ' +
    'call again to wait longer) instead of sleep loops.',
  'Tool names are the API operation ids in snake_case (createTask → create_task); search by verb and noun ' +
    '(e.g. "create task", "inbox answer", "memory", "wait"). The list holds only what this session may call ' +
    '(its token and the mode allowlist vibem_mcp.tools.<mode>).',
  'Arguments: path params at the top level, plus `query` and `body` objects as in the API. A destructive call by a ' +
    'controller answers 409 confirmation_required: the owner gets a card in your chat (the same inbox item) with the call and your ' +
    '`why`; on approval the master runs exactly that call once as you — do not repeat it; get_confirmation (`wait`) ' +
    'returns its result, and a later outcome reaches a session as a message.',
  'An owner-only write of a controller or chat session (403) becomes a card in its chat with the exact call and ' +
    'your `why`; when the owner applies it, the master makes it once and the result arrives as a message.',
].join('\n');

/** A caller with what the danger switches open for it (VM-812: stdio learns them from `GET /auth/me`). */
export interface McpCallerInfo {
  caller: McpCaller;
  allowAll?: boolean;
  dangerMode?: boolean;
}

export interface McpHandlerOptions {
  execute: McpExecute;
  filter?: McpToolFilter;
  /**
   * Resolves the caller kind when it is not known up front (stdio: asks the master `GET /auth/me` with the session's
   * token). Called once, on the first `tools/list` / `tools/call`; undefined or a failure = no scope filter (the API
   * still refuses what the token may not do). Ignored when `filter.caller` is set.
   */
  resolveCaller?: () => Promise<McpCaller | McpCallerInfo | undefined>;
  version?: string;
  /**
   * Adjusts a listed tool for this transport (task 551: stdio `vibem-mcp` also takes local `{path}` attachments and
   * says so in the input schema); the call still goes to the tool's operation.
   */
  adaptTool?: (tool: McpTool) => McpTool;
}

export class McpHandler {
  private loaded: Promise<McpTool[]> | undefined;

  constructor(private readonly opts: McpHandlerOptions) {
    if (opts.filter?.caller || !opts.resolveCaller) this.loaded = Promise.resolve(this.adapt(mcpTools(opts.filter)));
  }

  private adapt(tools: McpTool[]): McpTool[] {
    const fn = this.opts.adaptTool;
    return fn ? tools.map((t) => fn(t)) : tools;
  }

  /** The tools this session lists (filtered by group/name and by the caller's scope). */
  tools(): Promise<McpTool[]> {
    this.loaded ??= this.opts.resolveCaller!()
      .catch(() => undefined)
      .then((resolved) => {
        const info = typeof resolved === 'string' ? { caller: resolved } : resolved;
        return this.adapt(
          mcpTools({
            ...this.opts.filter,
            ...(info ? { caller: info.caller } : {}),
            ...(info?.allowAll ? { allowAll: true } : {}),
            ...(info?.dangerMode ? { dangerMode: true } : {}),
          }),
        );
      });
    return this.loaded;
  }

  /** Handles one message (or a batch); returns the response(s), or null for notifications. */
  async handle(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(message)) {
      const out = (await Promise.all(message.map((m) => this.one(m)))).filter((r): r is JsonRpcResponse => r !== null);
      return out.length ? out : null;
    }
    return this.one(message);
  }

  private async one(raw: unknown): Promise<JsonRpcResponse | null> {
    const msg = raw as Partial<JsonRpcRequest> | null;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    const notification = msg.id === undefined;
    const id = msg.id ?? null;
    const ok = (result: unknown): JsonRpcResponse | null => (notification ? null : { jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string): JsonRpcResponse | null =>
      notification ? null : { jsonrpc: '2.0', id, error: { code, message } };
    switch (msg.method) {
      case 'initialize': {
        const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
        return ok({
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'vibem-mcp', version: this.opts.version ?? '0.0.0' },
          instructions: MCP_INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: (await this.tools()).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        });
      case 'tools/call': {
        const name = msg.params?.name;
        const tool = typeof name === 'string' ? (await this.tools()).find((t) => t.name === name) : undefined;
        if (!tool) return fail(-32602, `unknown tool: ${String(name).slice(0, 100)}`);
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const confirm = tool.destructive && typeof args.confirm === 'string' ? args.confirm : undefined;
          // A write's why (VM-1767): shown on the owner_action card the master files when the call is owner-only.
          const why = typeof args.why === 'string' && args.why.trim() ? args.why : undefined;
          const input = toCallInput(tool, args);
          const result = await (confirm || why
            ? this.opts.execute(tool.operationId, input, {
                ...(confirm ? { confirm } : {}),
                ...(why ? { why, tool: tool.name } : {}),
              })
            : this.opts.execute(tool.operationId, input));
          const text = result === undefined ? 'ok' : JSON.stringify(result);
          const route = await taskRouteNote(tool, input, result, this.opts.execute);
          return ok({
            content: [{ type: 'text', text }, ...(route ? [{ type: 'text', text: route }] : [])],
            ...(result && typeof result === 'object' && !Array.isArray(result)
              ? { structuredContent: result as Record<string, unknown> }
              : {}),
          });
        } catch (err) {
          const e = err as { status?: number; code?: string; message?: string; details?: unknown };
          const prefix = e.status ? `${e.status} ${e.code ?? 'error'}: ` : '';
          const detail = formatErrorDetails(e.details);
          return ok({
            content: [{ type: 'text', text: `${prefix}${e.message ?? String(err)}${detail ? ` — ${detail}` : ''}` }],
            ...(e.status
              ? {
                  structuredContent: {
                    error: {
                      status: e.status,
                      code: e.code ?? 'error',
                      message: e.message ?? '',
                      ...(e.details !== undefined ? { details: e.details } : {}),
                    },
                  },
                }
              : {}),
            isError: true,
          });
        }
      }
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return fail(-32601, `method not found: ${msg.method.slice(0, 100)}`);
    }
  }
}
