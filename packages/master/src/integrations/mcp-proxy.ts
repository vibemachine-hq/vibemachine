/**
 * "MCP for agents" (SPEC §17.44.6, task VM-821): an integration's third-party MCP server reaches runs through the
 * master. Runs get a generated MCP entry (`integration-<name>`, `source: integration:<name>`) pointing at
 * `${VIBEM_API}/api/v1/integrations/<id>/mcp` with their own session token; the master forwards each JSON-RPC message
 * to the remote server (Streamable HTTP) with the integration's credential added, so the token never enters a run
 * container. Tools are filtered by the toggle's allowlist and, unless `write_tools` is on and the caller's permissions
 * allow writes, to tools the server annotates read-only; every tool call is rate-limited and audited like an op.
 *
 * Turning the toggle off (or disabling the integration, or narrowing its allowed projects) removes the entry from new
 * runs and makes the proxy refuse running ones at once. A stdio server in a node sidecar and per-run tokens for
 * servers that must run in the container are later forms (not accepted by the toggle yet).
 */
import { WORK_MODES, type IntegrationMcpServer, type McpServer, type RunMode } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import type { IntegrationOpsService, OpsCaller } from './ops.js';
import type { IntegrationService } from './service.js';
import { DEFAULT_MCP_MODES } from './service.js';

/** Upstream answer budget per message. */
const UPSTREAM_TIMEOUT_MS = 60_000;
/** Largest upstream answer the proxy reads. */
const ANSWER_MAX = 4 * 1024 * 1024;
/** JSON-RPC "invalid params": a tool the caller may not use. */
const TOOL_REFUSED = -32602;

export interface IntegrationMcpDeps {
  integrations: IntegrationService;
  ops: IntegrationOpsService;
  repos: Pick<Repositories, 'runs'>;
  fetch?: typeof fetch;
}

/** What a stored toggle says (`mcp` of the row, VM-821 fields). */
export interface McpToggle {
  enabled: boolean;
  server: IntegrationMcpServer | null;
  modes: RunMode[];
  tool_allowlist: string[];
  write_tools: boolean;
}

export function toggleOf(row: Pick<IntegrationRow, 'mcp'>): McpToggle {
  const m = row.mcp as Record<string, unknown>;
  return {
    enabled: m.enabled === true,
    server: (m.server as IntegrationMcpServer | null | undefined) ?? null,
    modes: (m.modes as RunMode[] | undefined) ?? [...DEFAULT_MCP_MODES],
    tool_allowlist: (m.tool_allowlist as string[] | undefined) ?? [],
    write_tools: m.write_tools === true,
  };
}

/** The generated catalog name of an integration's MCP entry. */
export function integrationMcpName(name: string): string {
  return `integration-${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`.slice(0, 64);
}

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type Answer = { status: number; body: unknown; session?: string | null };

export class IntegrationMcpProxy {
  /** Tools each integration's server annotates read-only (from the tools/list answers that passed the proxy). */
  private readonly readOnly = new Map<string, Set<string>>();

  constructor(private readonly deps: IntegrationMcpDeps) {}

  /** Whether runs of `projectId` in `mode` get the integration's server. */
  private serves(row: IntegrationRow, projectId: string, mode: RunMode | null): boolean {
    const t = toggleOf(row);
    if (!row.enabled || !t.enabled || !t.server) return false;
    if (row.allowed_projects.length > 0 && !row.allowed_projects.includes(projectId)) return false;
    return mode === null || t.modes.includes(mode);
  }

  /** Generated MCP entries for runs of a project in a mode (dispatch, the project's MCP view). */
  entries(projectId: string, mode: RunMode): McpServer[] {
    return this.deps.integrations
      .rows()
      .filter((r) => this.serves(r, projectId, mode))
      .map((r) => this.entry(r));
  }

  /** Every generated entry (the MCP catalog list): read-only, changed through the integration. */
  catalogEntries(): McpServer[] {
    return this.deps.integrations
      .rows()
      .filter((r) => r.enabled && toggleOf(r).enabled && toggleOf(r).server)
      .map((r) => this.entry(r));
  }

  private entry(row: IntegrationRow): McpServer {
    const t = toggleOf(row);
    return {
      name: integrationMcpName(row.name),
      version: row.version,
      transport: 'http',
      command: null,
      args: [],
      // The node puts the master URL as the run reaches it in place of ${VIBEM_API} (urls take no other references).
      url: `\${VIBEM_API}/api/v1/integrations/${row.id}/mcp`,
      needs_secret: null,
      default_modes: t.modes.filter((m): m is McpServer['default_modes'][number] =>
        (WORK_MODES as readonly string[]).includes(m),
      ),
      description: `MCP server of integration ${row.name} (${row.provider}) through the master; the credential stays on the master`,
      providers: ['claude', 'codex'],
      env: {},
      builtin: false,
      scope: row.allowed_projects.length === 1 ? 'project' : 'global',
      project_id: row.allowed_projects.length === 1 ? row.allowed_projects[0]! : null,
      install: null,
      // The session's own token: the proxy knows the run (project, mode, permissions) from it.
      headers: { Authorization: 'Bearer ${VIBEM_TOKEN}' },
      enabled: true,
      tool_allowlist: [...t.tool_allowlist],
      resources: {},
      notes: '',
      source: `integration:${row.name}`,
    };
  }

  /** The caller may use the server: its project is allowed, a run's mode is in the toggle. 404 otherwise. */
  private rowFor(ref: string, caller: OpsCaller): IntegrationRow {
    const g = caller.grant;
    const projectId = g.kind === 'run' || g.kind === 'controller' ? g.project : null;
    const row = this.deps.integrations.rowOf(ref, projectId ? { projectId } : {});
    const mode = g.kind === 'run' ? ((this.deps.repos.runs.get(g.run)?.mode as RunMode | undefined) ?? null) : null;
    const t = toggleOf(row);
    const ok = projectId ? this.serves(row, projectId, g.kind === 'run' ? mode : null) : row.enabled && t.enabled;
    if (!ok || !t.server || (g.kind === 'run' && !mode)) {
      throw new HttpError(404, 'not_found', `integration ${ref} has no MCP server for this caller`, {
        reason: 'mcp_off',
      });
    }
    return row;
  }

  /** May the caller use this tool: allowlist, then read-only unless writes are on and allowed. */
  private toolAllowed(row: IntegrationRow, tool: string, writes: boolean): boolean {
    const t = toggleOf(row);
    if (t.tool_allowlist.length > 0 && !t.tool_allowlist.includes(tool)) return false;
    return writes || (this.readOnly.get(row.id)?.has(tool) ?? false);
  }

  /** `POST /integrations/:ref/mcp`: one JSON-RPC message (or a batch) through to the server. */
  async handle(
    ref: string,
    body: unknown,
    caller: OpsCaller,
    actor: string,
    headers: { session?: string | undefined; protocol?: string | undefined },
  ): Promise<Answer> {
    const row = this.rowFor(ref, caller);
    // Using the server at all is a read; write tools need ops_write too (and the toggle's write_tools).
    const projectId = caller.grant.kind === 'run' || caller.grant.kind === 'controller' ? caller.grant.project : null;
    if (!this.deps.ops.may(caller, false, projectId)) {
      throw new HttpError(403, 'forbidden', 'integrations.ops_read is denied for this caller', {
        reason: 'permission_denied',
        capability: 'integrations.ops_read',
      });
    }
    const writes = toggleOf(row).write_tools && this.deps.ops.may(caller, true, projectId);
    if (Array.isArray(body)) {
      const out: unknown[] = [];
      let session: string | null | undefined;
      for (const msg of body) {
        const a = await this.one(row, msg as JsonRpc, caller, actor, writes, headers, projectId);
        session = a.session ?? session;
        if (a.body !== null && a.body !== undefined) out.push(a.body);
      }
      return out.length ? { status: 200, body: out, session } : { status: 202, body: null, session };
    }
    if (!body || typeof body !== 'object') throw HttpError.badRequest('expected a JSON-RPC message');
    return this.one(row, body as JsonRpc, caller, actor, writes, headers, projectId);
  }

  private refuse(msg: JsonRpc, message: string): Answer {
    return { status: 200, body: { jsonrpc: '2.0', id: msg.id ?? null, error: { code: TOOL_REFUSED, message } } };
  }

  private async one(
    row: IntegrationRow,
    msg: JsonRpc,
    caller: OpsCaller,
    actor: string,
    writes: boolean,
    headers: { session?: string | undefined; protocol?: string | undefined },
    projectId: string | null,
  ): Promise<Answer> {
    if (msg.method !== 'tools/call') return this.forward(row, msg, headers, writes);
    const tool = typeof msg.params?.name === 'string' ? msg.params.name : '';
    const entry = { integration: row.name, integration_id: row.id, op: `mcp:${tool}`, target: null };
    const started = Date.now();
    if (!this.toolAllowed(row, tool, writes)) {
      this.deps.ops.audit(caller, actor, entry, projectId, 'refused', 0);
      return this.refuse(msg, `tool ${tool} is not available through integration ${row.name}`);
    }
    try {
      this.deps.ops.rateCheck(caller);
    } catch (err) {
      this.deps.ops.audit(caller, actor, entry, projectId, '429 rate_limited', 0);
      throw err;
    }
    try {
      const answer = await this.forward(row, msg, headers, writes);
      const failed = (answer.body as { error?: unknown; result?: { isError?: boolean } } | null) ?? null;
      const status = failed?.error ? 'error' : failed?.result?.isError ? 'tool_error' : 'ok';
      this.deps.ops.audit(caller, actor, entry, projectId, status, Date.now() - started);
      return answer;
    } catch (err) {
      const status = err instanceof HttpError ? `${err.statusCode} ${err.code}` : 'error';
      this.deps.ops.audit(caller, actor, entry, projectId, status, Date.now() - started);
      throw err;
    }
  }

  /** Sends one message to the server with the credential; answers JSON (an SSE answer is read to its response). */
  private async forward(
    row: IntegrationRow,
    msg: JsonRpc,
    headers: { session?: string | undefined; protocol?: string | undefined },
    writes: boolean,
  ): Promise<Answer> {
    const server = toggleOf(row).server!;
    let cfg;
    try {
      await this.deps.integrations.prepare(row); // external secret refs (VM-852)
      cfg = this.deps.integrations.adapterConfig(row);
    } catch (err) {
      throw new HttpError(502, 'unavailable', this.deps.integrations.scrubFor(String(err), undefined), {
        reason: 'integration_failed',
      });
    }
    const out: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (cfg.auth.secret) {
      out[(server.auth_header ?? 'Authorization').toLowerCase()] =
        `${server.auth_prefix ?? 'Bearer '}${cfg.auth.secret}`;
    }
    if (headers.session) out['mcp-session-id'] = headers.session;
    if (headers.protocol) out['mcp-protocol-version'] = headers.protocol;
    const scrub = (s: string) => this.deps.integrations.scrubFor(s, cfg, Number.MAX_SAFE_INTEGER);
    let res: Response;
    try {
      res = await (this.deps.fetch ?? fetch)(server.url, {
        method: 'POST',
        headers: out,
        body: JSON.stringify(msg),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (err) {
      throw new HttpError(502, 'unavailable', `MCP server of ${row.name} unreachable: ${scrub(String(err))}`, {
        reason: 'integration_failed',
      });
    }
    const session = res.headers.get('mcp-session-id');
    if (res.status === 202 || msg.id === undefined) {
      await res.body?.cancel().catch(() => undefined);
      return { status: 202, body: null, session };
    }
    if (!res.ok) {
      const text = scrub((await res.text().catch(() => '')).slice(0, 500));
      // 404 = the server forgot the session: the client starts a new one.
      throw new HttpError(
        res.status === 404 ? 404 : 502,
        res.status === 404 ? 'not_found' : 'unavailable',
        `MCP server of ${row.name} answered ${res.status}${text ? `: ${text}` : ''}`,
        {
          reason: 'integration_failed',
        },
      );
    }
    const raw = await readAnswer(res, msg.id);
    let answer = JSON.parse(scrub(JSON.stringify(raw))) as { result?: { tools?: unknown[] } } | null;
    if (msg.method === 'tools/list' && answer?.result && Array.isArray(answer.result.tools)) {
      answer = { ...answer, result: { ...answer.result, tools: this.filterTools(row, answer.result.tools, writes) } };
    }
    return { status: 200, body: answer, session };
  }

  /** Remembers read-only tools; keeps the ones the caller may use. */
  private filterTools(row: IntegrationRow, tools: unknown[], writes: boolean): unknown[] {
    const ro = this.readOnly.get(row.id) ?? new Set<string>();
    for (const t of tools as { name?: unknown; annotations?: { readOnlyHint?: unknown } }[]) {
      if (typeof t.name !== 'string') continue;
      if (t.annotations?.readOnlyHint === true) ro.add(t.name);
      else ro.delete(t.name);
    }
    this.readOnly.set(row.id, ro);
    return tools.filter((t) => {
      const name = (t as { name?: unknown }).name;
      return typeof name === 'string' && this.toolAllowed(row, name, writes);
    });
  }
}

/** The JSON-RPC response to `id` from a JSON or an SSE answer (an SSE stream is read only up to it). */
async function readAnswer(res: Response, id: JsonRpc['id']): Promise<unknown> {
  const sse = (res.headers.get('content-type') ?? '').includes('text/event-stream');
  if (!res.body)
    throw new HttpError(502, 'unavailable', 'the MCP server answered nothing', { reason: 'integration_failed' });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  let scanned = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      size += value.byteLength;
      if (size > ANSWER_MAX) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(502, 'unavailable', 'the MCP server answered too much', { reason: 'result_too_large' });
      }
      text += decoder.decode(value, { stream: !done });
    }
    if (sse) {
      // Complete events so far: look for the response, stop reading once it is there.
      const end = text.lastIndexOf('\n\n');
      if (end >= scanned) {
        const found = answerIn(text.slice(scanned, end), id);
        scanned = end + 2;
        if (found) {
          await reader.cancel().catch(() => undefined);
          return found;
        }
      }
    }
    if (done) break;
  }
  if (!sse) return JSON.parse(text) as unknown;
  const found = answerIn(text.slice(scanned), id);
  if (found) return found;
  throw new HttpError(502, 'unavailable', 'the MCP server ended its stream without an answer', {
    reason: 'integration_failed',
  });
}

function answerIn(events: string, id: JsonRpc['id']): unknown {
  for (const event of events.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = event
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    try {
      const m = JSON.parse(data) as JsonRpc & { result?: unknown; error?: unknown };
      if (m.id === id && (m.result !== undefined || m.error !== undefined)) return m;
    } catch {
      // not JSON: skip
    }
  }
  return undefined;
}
