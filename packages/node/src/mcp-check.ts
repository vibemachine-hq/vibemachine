/**
 * MCP server check (SPEC §13 "Check", task 40; dispatched from the master by task 137): start the server the way runs
 * do — stdio servers in the run image through the runtime, remote (http) servers over the network — send MCP
 * `initialize` + `tools/list`, and report its tools with an estimate of the context they cost (schema tokens ≈ JSON
 * characters / 4). Nothing is installed or downloaded here: stdio servers are in the image or installed in the node's `tools/` (task 257;
 * the caller mounts them and puts them on PATH).
 */
import type { Runtime, RuntimeMount } from '@vibem/shared';
import { managedLabels } from '@vibem/shared/node';
import { SESSION_PATHS, type NodeDataDir } from './data-dir.js';
import { mcpToolSpec } from './tools.js';

export interface McpCheckTarget {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string | null;
  args: readonly string[];
  url?: string | null;
  /** Resolved env of the server process (see `renderMcpConfig`). */
  env?: Readonly<Record<string, string>>;
  /** HTTP headers of http servers (resolved). */
  headers?: Readonly<Record<string, string>>;
  /** Node install of the server (task 257): checked against that installed version. */
  install?: { kind: string; package?: string | undefined; version?: string | undefined } | null | undefined;
  /** The project of a project-only server: checked in that project's run image (VM-3083). */
  project?: { id: string; slug: string; own_image?: true | undefined } | undefined;
}

export interface McpCheckResult {
  name: string;
  ok: boolean;
  tools: string[];
  /** Estimated tokens the tool schemas add to every session. */
  schema_tokens: number;
  ms: number;
  error?: string;
  /** Set for a server with a `project`: whether it ran in that project's run image (VM-3083). */
  project_image?: boolean;
}

export interface McpCheckOptions {
  runtime?: Runtime;
  /** Run image for stdio servers (default `vibemachine-run:latest`). */
  image?: string;
  timeoutMs?: number;
  /** Mounts of the server's container (the node's tools for installed servers, task 257). */
  mounts?: readonly RuntimeMount[];
  /**
   * The run image this node has for a project (`ProjectImages.current`): null = the project's runs use the plain
   * one, undefined = unknown here (the check runs in the plain image and says so).
   */
  projectImage?: (project: NonNullable<McpCheckTarget['project']>) => Promise<string | null | undefined>;
  /** Container network (`none` proves an installed server needs no download; default bridge). */
  network?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const PROTOCOL = '2025-06-18';
const initialize = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'vibem-mcp-check', version: '1' } },
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const toolsList = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list' });

/**
 * Runs "$@" with the requests on stdin, which stays open for `VIBEM_MCP_HOLD` seconds; ends with the server and its exit
 * code. Not a plain pipeline: the shell would wait for the `sleep` after a server that exited at once (VM-3086).
 */
export const SERVER_WITH_REQUESTS = [
  'p=$(mktemp -u) && mkfifo -m 600 "$p" || exit 1',
  '(printf "%s\\n" "$VIBEM_MCP_REQUEST"; exec sleep "$VIBEM_MCP_HOLD") > "$p" &',
  'f=$!',
  '"$@" < "$p"',
  'c=$?',
  'kill "$f" 2>/dev/null',
  'rm -f "$p"',
  'exit "$c"',
].join('\n');

interface Tool {
  name?: unknown;
}

export async function checkMcpServer(target: McpCheckTarget, opts: McpCheckOptions = {}): Promise<McpCheckResult> {
  const now = opts.now ?? Date.now;
  const started = now();
  const done = (ok: boolean, tools: Tool[], error?: string): McpCheckResult => ({
    name: target.name,
    ok,
    tools: tools.map((t) => String(t.name ?? '?')),
    schema_tokens: Math.ceil(JSON.stringify(tools).length / 4),
    ms: now() - started,
    ...(error ? { error } : {}),
  });
  try {
    const tools = target.transport === 'stdio' ? await checkStdio(target, opts) : await checkHttp(target, opts);
    return tools.length > 0 ? done(true, tools) : done(false, tools, 'the server lists no tools');
  } catch (err) {
    return done(false, [], (err as Error).message);
  }
}

async function checkStdio(target: McpCheckTarget, opts: McpCheckOptions): Promise<Tool[]> {
  if (!opts.runtime) throw new Error('stdio check needs a runtime');
  if (!target.command) throw new Error('stdio server without command');
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const request = [initialize(1), initialized, toolsList(2)].map((m) => JSON.stringify(m)).join('\n');
  // The server reads the requests from a pipe that stays open until the check is done (many servers exit on EOF).
  const handle = await opts.runtime.start({
    runId: `mcpcheck-${target.name.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-${Date.now().toString(36)}`,
    image: opts.image ?? 'vibemachine-run:latest',
    argv: ['sh', '-c', SERVER_WITH_REQUESTS, 'sh', target.command, ...target.args],
    env: { ...target.env, VIBEM_MCP_REQUEST: request, VIBEM_MCP_HOLD: String(Math.ceil(timeoutMs / 1000) + 5) },
    cwd: '/tmp',
    ...(opts.mounts?.length ? { mounts: [...opts.mounts] } : {}),
    ...(opts.network ? { network: opts.network } : {}),
    limits: { memoryMb: 1024, cpus: 1, pids: 512 },
    labels: { ...managedLabels({ kind: 'mcp_install', createdBy: 'system' }), 'vibem.mcp': target.name },
  });
  const timer = setTimeout(() => void handle.stop(1000), timeoutMs);
  const stderr: string[] = [];
  try {
    for await (const line of handle.output()) {
      const msg = parseMessage(line);
      if (!msg) {
        if (line.trim()) stderr.push(line.trim());
        continue;
      }
      if (msg.id === 1 && msg.error) throw new Error(`initialize failed: ${errorText(msg.error)}`);
      if (msg.id === 2) {
        if (msg.error) throw new Error(`tools/list failed: ${errorText(msg.error)}`);
        return toolsOf(msg.result);
      }
    }
    const exit = await handle.wait();
    throw new Error(
      `no tools/list answer (exit ${exit.exitCode ?? exit.signal ?? '?'})${stderr.length ? `: ${stderrExcerpt(stderr)}` : ''}`,
    );
  } finally {
    clearTimeout(timer);
    await handle.stop(1000).catch(() => undefined);
  }
}

async function checkHttp(target: McpCheckTarget, opts: McpCheckOptions): Promise<Tool[]> {
  if (target.transport !== 'http') throw new Error(`${target.transport} transport is not checked (use http)`);
  if (!target.url) throw new Error('http server without url');
  const f = opts.fetch ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  let session: string | undefined;
  const post = async (body: unknown) => {
    const res = await f(target.url!, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...target.headers,
        'mcp-protocol-version': PROTOCOL,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    session = res.headers.get('mcp-session-id') ?? session;
    if (!res.ok && res.status !== 202) throw new Error(`HTTP ${res.status} from ${target.url}`);
    const text = await res.text();
    // Streamable HTTP answers with JSON or an SSE stream of `data:` lines.
    const candidates = res.headers.get('content-type')?.includes('text/event-stream')
      ? text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
      : [text];
    return candidates.map(parseMessage).filter((m): m is RpcMessage => m !== null);
  };
  const init = (await post(initialize(1))).find((m) => m.id === 1);
  if (!init) throw new Error('no initialize answer');
  if (init.error) throw new Error(`initialize failed: ${errorText(init.error)}`);
  await post(initialized);
  const list = (await post(toolsList(2))).find((m) => m.id === 2);
  if (!list) throw new Error('no tools/list answer');
  if (list.error) throw new Error(`tools/list failed: ${errorText(list.error)}`);
  return toolsOf(list.result);
}

interface RpcMessage {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

function parseMessage(line: string): RpcMessage | null {
  const t = line.trim();
  if (!t.startsWith('{')) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === 'object' && (v as { jsonrpc?: unknown }).jsonrpc === '2.0' ? (v as RpcMessage) : null;
  } catch {
    return null;
  }
}

function toolsOf(result: unknown): Tool[] {
  const tools = (result as { tools?: unknown } | undefined)?.tools;
  return Array.isArray(tools) ? (tools as Tool[]) : [];
}

function errorText(e: unknown): string {
  const m = (e as { message?: unknown }).message;
  return typeof m === 'string' ? m : JSON.stringify(e);
}

/**
 * A check on this node (task 257): a server with a node install runs from its installed version — `tools/` mounted
 * read-only at `/vibem/tools` and `tools/mcp-<name>/<version>/bin` first on PATH, exactly as runs see it; a node without
 * that version reports the check failed (install it first). Other servers check as before. A project-only stdio server
 * starts in its project's run image when this node has it (VM-3083); a check never builds one (it has no checkout).
 */
export async function checkOnNode(
  target: McpCheckTarget,
  dataDir: Pick<NodeDataDir, 'tools' | 'sessionData'>,
  opts: McpCheckOptions = {},
): Promise<McpCheckResult> {
  if (!target.project || target.transport !== 'stdio') return checkInstalled(target, dataDir, opts);
  const own = await opts.projectImage?.(target.project).catch(() => undefined);
  const result = await checkInstalled(target, dataDir, own ? { ...opts, image: own } : opts);
  return { ...result, project_image: own !== undefined };
}

async function checkInstalled(
  target: McpCheckTarget,
  dataDir: Pick<NodeDataDir, 'tools' | 'sessionData'>,
  opts: McpCheckOptions,
): Promise<McpCheckResult> {
  const found = target.install
    ? mcpToolSpec({ name: target.name, command: target.command ?? null, install: target.install })
    : null;
  if (!found) return checkMcpServer(target, opts);
  const installed = (await dataDir.tools()).find((t) => t.name === found.tool)?.versions ?? [];
  if (!installed.includes(found.version)) {
    return {
      name: target.name,
      ok: false,
      tools: [],
      schema_tokens: 0,
      ms: 0,
      error: `${target.name} ${found.version} is not installed on this node (vibem mcp install ${target.name})`,
    };
  }
  const session = await dataDir.sessionData({ pins: { [found.tool]: found.version } });
  return checkMcpServer(
    { ...target, env: { ...session.env, ...target.env } },
    { ...opts, mounts: session.mounts.filter((m) => m.target === SESSION_PATHS.tools) },
  );
}

/**
 * The useful part of a failed server's output: the first error lines (npm prints the cause first —
 * `404 Not Found - GET https://registry…` — and a generic footer last), else the last lines (task 262).
 */
export function stderrExcerpt(lines: readonly string[], max = 3): string {
  const errors = lines.filter((l) =>
    /\b(err(or)?|fatal|panic|not found|denied|refused|missing)\b|\bE[A-Z0-9]{3,}\b/i.test(l),
  );
  const picked = errors.length ? errors.slice(0, max) : lines.slice(-max);
  return picked.join(' | ').slice(0, 300);
}
