/**
 * The JSON-RPC side of `vibem-mcp` (MCP 2025-06-18, tools only): `initialize`, `ping`, `tools/list`, `tools/call` and
 * notifications. Transport-agnostic: the stdio bin feeds it lines, the master's Streamable HTTP endpoint feeds it
 * POST bodies. A tool call runs the operation through `execute` (the normal API client with the caller's token); API
 * errors become tool results with `isError` so the model sees the message (scope refusals included).
 */
import { mcpTools, toCallInput, type McpTool, type McpToolFilter } from './tools.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export type McpExecute = (
  operationId: McpTool['operationId'],
  input: ReturnType<typeof toCallInput>,
) => Promise<unknown>;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown } };

export interface McpHandlerOptions {
  execute: McpExecute;
  filter?: McpToolFilter;
  version?: string;
}

export class McpHandler {
  private readonly tools: McpTool[];
  private readonly byName: Map<string, McpTool>;

  constructor(private readonly opts: McpHandlerOptions) {
    this.tools = mcpTools(opts.filter);
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
  }

  get toolCount(): number {
    return this.tools.length;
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
          instructions:
            'VibeMachine API as tools (projects, tasks, milestones, inbox, memory, config, runs, nodes, …). ' +
            'Arguments: path params at the top level, plus `query` and `body` objects as in the API.',
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({
          tools: this.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        });
      case 'tools/call': {
        const name = msg.params?.name;
        const tool = typeof name === 'string' ? this.byName.get(name) : undefined;
        if (!tool) return fail(-32602, `unknown tool: ${String(name).slice(0, 100)}`);
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          const result = await this.opts.execute(tool.operationId, toCallInput(tool, args));
          const text = result === undefined ? 'ok' : JSON.stringify(result);
          return ok({
            content: [{ type: 'text', text }],
            ...(result && typeof result === 'object' && !Array.isArray(result)
              ? { structuredContent: result as Record<string, unknown> }
              : {}),
          });
        } catch (err) {
          const e = err as { status?: number; code?: string; message?: string };
          const prefix = e.status ? `${e.status} ${e.code ?? 'error'}: ` : '';
          return ok({ content: [{ type: 'text', text: `${prefix}${e.message ?? String(err)}` }], isError: true });
        }
      }
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return fail(-32601, `method not found: ${msg.method.slice(0, 100)}`);
    }
  }
}
