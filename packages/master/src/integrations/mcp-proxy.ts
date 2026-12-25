/**
 * "MCP for agents" (SPEC §17.44.6, task VM-821): an integration's third-party MCP server reaches runs through the
 * master. Runs get a generated MCP entry (`integration-<name>`, `source: integration:<name>`) pointing at
 * `${VIBEM_API}/api/v1/integrations/<id>/mcp` with their own session token; the master forwards each JSON-RPC message
 * to the remote server (Streamable HTTP) with the integration's credential added, so the token never enters a run
 * container. Tools are filtered by the toggle's allowlist and, unless `write_tools` is on and the caller's permissions
 * allow writes, to tools the server annotates read-only; every tool call is rate-limited and audited like an op, and
 * so is every other message that can bring the server's text (resources, prompts, …; only without a tool allowlist).
 *
 * A stdio server (task VM-1058) runs in a memory-capped sidecar container on a node instead, outside every run
 * container, with the credential in its env: the proxy forwards each message over the node channel (`mcp.sidecar`) to
 * the toggle's node or, without one, the node that ran it last while it stays connected, else the first connected one
 * (by name) whose channel may carry the credential. Filtering, rate limit and audit are the same for both forms.
 *
 * Turning the toggle off (or disabling the integration, or narrowing its allowed projects) removes the entry from new
 * runs and makes the proxy refuse running ones at once; `syncSidecars` stops sidecars whose toggle went off or changed
 * to another form. Per-run tokens for servers that must run in the container are a later form (not accepted yet).
 */
import {
  configModeOf,
  mcpSessionModes,
  WORK_MODES,
  type IntegrationMcpServer,
  type IntegrationMcpStdioServer,
  type McpServer,
  type NodeMcpSidecarSpec,
  type RunMode,
} from '@vibem/shared';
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
/** Pages of a server's tool list the proxy reads by itself. */
const TOOL_PAGES_MAX = 50;
/**
 * Messages every client sends to connect and to see what a server has: forwarded without a rate check or a record.
 * Everything else but a notification counts as a call, methods this list does not know included.
 */
const HOUSEKEEPING: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'logging/setLevel',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
]);
/** Lists of what only a server without a tool allowlist serves, with the field that holds the entries. */
const UNLISTED: Readonly<Record<string, string>> = {
  'resources/list': 'resources',
  'resources/templates/list': 'resourceTemplates',
  'prompts/list': 'prompts',
};
/** Caller-given text for an audit entry: one line (merge cards are read back by line), bounded. */
const auditText = (v: unknown, max: number): string =>
  (typeof v === 'string' ? v : '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, max);

/** A stdio sidecar without messages for this long is stopped on its node (the next message starts it again). */
export const MCP_SIDECAR_IDLE_S = 600;

/** The nodes' side of stdio sidecars (NodeService, task VM-1058). */
export interface McpSidecarHost {
  /** Connected nodes that can run sidecars; `secure` = the channel may carry a credential. */
  nodes(): { id: string; name: string; secure: boolean }[];
  send(nodeId: string, spec: NodeMcpSidecarSpec, message: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  stop(nodeId: string, key: string): Promise<boolean>;
}

export interface IntegrationMcpDeps {
  integrations: IntegrationService;
  ops: IntegrationOpsService;
  repos: Pick<Repositories, 'runs'>;
  fetch?: typeof fetch;
  /** stdio servers (VM-1058); without it they answer 409 `node_unavailable`. Set later with `attachSidecars`. */
  sidecars?: McpSidecarHost;
}

/** What a stored toggle says (`mcp` of the row, VM-821 fields). */
export interface McpToggle {
  enabled: boolean;
  server: IntegrationMcpServer | null;
  modes: RunMode[];
  tool_allowlist: string[];
  write_tools: boolean;
  /** The owner trusts its answers (VM-1306); off = tool calls are untrusted input (a run's merge is held, VM-856). */
  trusted_answers: boolean;
}

export function toggleOf(row: Pick<IntegrationRow, 'mcp'>): McpToggle {
  const m = row.mcp as Record<string, unknown>;
  return {
    enabled: m.enabled === true,
    server: (m.server as IntegrationMcpServer | null | undefined) ?? null,
    // research/design stand for dev since VM-1839/1840 (VM-1903).
    modes: mcpSessionModes((m.modes as RunMode[] | undefined) ?? DEFAULT_MCP_MODES),
    tool_allowlist: (m.tool_allowlist as string[] | undefined) ?? [],
    write_tools: m.write_tools === true,
    trusted_answers: m.trusted_answers === true,
  };
}

/** The session env variable that carries an integration's per-run token (VM-1205). */
export function runTokenEnv(integrationId: string): string {
  return `VIBEM_MCP_TOKEN_${integrationId.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`;
}

/** The generated catalog name of an integration's MCP entry. */
export function integrationMcpName(name: string): string {
  return `integration-${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`.slice(0, 64);
}

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type Answer = { status: number; body: unknown; session?: string | null };
/** What the proxy knows of a server's tools. */
interface KnownTools {
  /** The server they belong to (the toggle's `server`): another one starts from nothing. */
  server: string;
  /** Annotated read-only, from the tools/list answers that passed the proxy. */
  readOnly: Set<string>;
  /** The whole list was seen: a tool that is not in `readOnly` is none. */
  complete: boolean;
}

type AuditEntry = Parameters<IntegrationOpsService['audit']>[2];

export class IntegrationMcpProxy {
  /** Tools of each integration's server (by integration id), in memory: {@link learnTools} asks again after a restart. */
  private readonly tools = new Map<string, KnownTools>();

  /** The node that runs each integration's stdio sidecar (by integration id). */
  private readonly sidecarNode = new Map<string, string>();
  private sidecars: McpSidecarHost | undefined;

  constructor(private readonly deps: IntegrationMcpDeps) {
    this.sidecars = deps.sidecars;
  }

  /** The node service exists after the proxy (app wiring). */
  attachSidecars(host: McpSidecarHost): void {
    this.sidecars = host;
  }

  /**
   * Stops the sidecars of integrations that no longer serve a stdio server (removed, disabled, toggle off, now http),
   * after integration writes. Errors are ignored: an unreachable node's sidecar idles out there.
   */
  async syncSidecars(): Promise<void> {
    const host = this.sidecars;
    if (!host) return;
    const rows = new Map(this.deps.integrations.rows().map((r) => [r.id, r]));
    for (const [id, nodeId] of [...this.sidecarNode]) {
      const row = rows.get(id);
      const t = row ? toggleOf(row) : null;
      if (row?.enabled && t?.enabled && t.server?.transport === 'stdio') continue;
      this.sidecarNode.delete(id);
      await host.stop(nodeId, id).catch(() => false);
    }
  }

  /** Whether runs of `projectId` in `mode` get the integration's server. */
  private serves(row: IntegrationRow, projectId: string, mode: RunMode | null): boolean {
    const t = toggleOf(row);
    if (!row.enabled || !t.enabled || !t.server) return false;
    if (row.allowed_projects.length > 0 && !row.allowed_projects.includes(projectId)) return false;
    return mode === null || t.modes.includes(configModeOf(mode));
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
    const inContainer = t.server?.transport === 'container' ? t.server : null;
    return {
      name: integrationMcpName(row.name),
      version: row.version,
      ...(inContainer
        ? {
            // The exception (VM-1205): the server runs in the run container with the run's own minted token.
            transport: 'stdio' as const,
            command: inContainer.command,
            args: [...(inContainer.args ?? [])],
            url: null,
            env: { ...inContainer.env, [inContainer.token_env ?? 'MCP_TOKEN']: `\${${runTokenEnv(row.id)}}` },
            headers: {},
            description: `MCP server of integration ${row.name} (${row.provider}) in the run container with a per-run token revoked at run end`,
          }
        : {
            transport: 'http' as const,
            command: null,
            args: [],
            // The node puts the master URL as the run reaches it in place of ${VIBEM_API} (urls take no other references).
            url: `\${VIBEM_API}/api/v1/integrations/${row.id}/mcp`,
            env: {},
            // The session's own token: the proxy knows the run (project, mode, permissions) from it.
            headers: { Authorization: 'Bearer ${VIBEM_TOKEN}' },
            description: `MCP server of integration ${row.name} (${row.provider}) through the master; the credential stays on the master`,
          }),
      needs_secret: null,
      default_modes: t.modes.filter((m): m is McpServer['default_modes'][number] =>
        (WORK_MODES as readonly string[]).includes(m),
      ),
      providers: ['claude', 'codex'],
      builtin: false,
      scope: row.allowed_projects.length === 1 ? 'project' : 'global',
      project_id: row.allowed_projects.length === 1 ? row.allowed_projects[0]! : null,
      install: null,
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
    return writes || this.knownTools(row).readOnly.has(tool);
  }

  private knownTools(row: IntegrationRow): KnownTools {
    const server = JSON.stringify(toggleOf(row).server);
    let known = this.tools.get(row.id);
    if (known?.server !== server) {
      known = { server, readOnly: new Set(), complete: false };
      this.tools.set(row.id, known);
    }
    return known;
  }

  /**
   * Whether a refusal may only mean that this master has not seen the server's tool list yet (VM-2324): it restarted
   * while the session, whose client listed the tools at its start, went on.
   */
  private toolUnknown(row: IntegrationRow, tool: string): boolean {
    const { tool_allowlist } = toggleOf(row);
    return (tool_allowlist.length === 0 || tool_allowlist.includes(tool)) && !this.knownTools(row).complete;
  }

  /** Reads the server's whole tool list with the caller's session; throws when the server does not answer it. */
  private async learnTools(
    row: IntegrationRow,
    headers: { session?: string | undefined; protocol?: string | undefined },
  ): Promise<void> {
    let cursor: string | undefined;
    for (let page = 0; page < TOOL_PAGES_MAX; page++) {
      const { body } = await this.forward(
        row,
        { jsonrpc: '2.0', id: 'vibem-tools-list', method: 'tools/list', ...(cursor ? { params: { cursor } } : {}) },
        headers,
        false,
      );
      const result = (body as { result?: { tools?: unknown; nextCursor?: unknown } } | null)?.result;
      if (!Array.isArray(result?.tools)) {
        throw new HttpError(
          502,
          'unavailable',
          `MCP server of ${row.name} did not list its tools: try the call again`,
          {
            reason: 'integration_failed',
          },
        );
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    this.knownTools(row).complete = true;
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
    if (toggleOf(row).server?.transport === 'container') {
      throw new HttpError(409, 'conflict', `the MCP server of ${row.name} runs inside the run container, not here`, {
        reason: 'mcp_in_container',
      });
    }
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
    const method = msg.method;
    // Without a method it is the client's answer to the server.
    if (method === undefined || method === null) return this.forward(row, msg, headers, writes);
    if (typeof method !== 'string') return this.refuse(msg, 'the method must be a string');
    if (HOUSEKEEPING.has(method) || method.startsWith('notifications/')) {
      return this.forward(row, msg, headers, writes);
    }
    const isTool = method === 'tools/call';
    const tool = typeof msg.params?.name === 'string' ? msg.params.name : '';
    // A third-party server's answer is text from outside unless the owner trusts it (VM-1306): recorded per call,
    // so a run that read it has its merge held (VM-856).
    const entry = {
      integration: row.name,
      integration_id: row.id,
      op: `mcp:${isTool ? tool : auditText(method, 100)}`,
      target: isTool ? null : auditText(msg.params?.uri ?? msg.params?.name, 300) || null,
      untrusted: !toggleOf(row).trusted_answers,
    };
    const started = Date.now();
    // A tool allowlist names all a caller may use: nothing else of the server is served then.
    let allowed = isTool ? this.toolAllowed(row, tool, writes) : toggleOf(row).tool_allowlist.length === 0;
    const learn = isTool && !allowed && this.toolUnknown(row, tool);
    if (learn) {
      this.rateCheck(caller, actor, entry, projectId);
      await this.audited(caller, actor, entry, projectId, started, () => this.learnTools(row, headers));
      allowed = this.toolAllowed(row, tool, writes);
    }
    if (!allowed) {
      this.deps.ops.audit(caller, actor, entry, projectId, 'refused', 0);
      return this.refuse(
        msg,
        isTool
          ? `tool ${tool} is not available through integration ${row.name}`
          : `integration ${row.name} serves only the tools of its allowlist, not ${auditText(method, 100)}`,
      );
    }
    if (!learn) this.rateCheck(caller, actor, entry, projectId);
    const answer = await this.audited(caller, actor, entry, projectId, started, () =>
      this.forward(row, msg, headers, writes),
    );
    const failed = (answer.body as { error?: unknown; result?: { isError?: boolean } } | null) ?? null;
    const status = failed?.error ? 'error' : failed?.result?.isError ? 'tool_error' : 'ok';
    this.deps.ops.audit(caller, actor, entry, projectId, status, Date.now() - started);
    return answer;
  }

  private rateCheck(caller: OpsCaller, actor: string, entry: AuditEntry, projectId: string | null): void {
    try {
      this.deps.ops.rateCheck(caller);
    } catch (err) {
      this.deps.ops.audit(caller, actor, entry, projectId, '429 rate_limited', 0);
      throw err;
    }
  }

  /** Runs `fn`; an error it throws is the call's outcome in the audit. */
  private async audited<T>(
    caller: OpsCaller,
    actor: string,
    entry: AuditEntry,
    projectId: string | null,
    started: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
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
    const scrub = (s: string) => this.deps.integrations.scrubFor(s, cfg, Number.MAX_SAFE_INTEGER);
    if (server.transport === 'container')
      throw new HttpError(409, 'conflict', 'not proxied', { reason: 'mcp_in_container' });
    const sent =
      server.transport === 'stdio'
        ? await this.viaSidecar(row, server, cfg.auth.secret ?? null, msg, scrub)
        : await this.viaHttp(row, server, cfg.auth.secret ?? null, msg, headers, scrub);
    if (sent.raw === null) return { status: 202, body: null, session: sent.session };
    let answer = this.deps.integrations.scrubAnswer(sent.raw, cfg) as {
      result?: { tools?: unknown[]; nextCursor?: unknown };
    } | null;
    if (msg.method === 'tools/list' && answer?.result && Array.isArray(answer.result.tools)) {
      answer = { ...answer, result: { ...answer.result, tools: this.filterTools(row, answer.result.tools, writes) } };
      // The whole list in one answer: nothing is left to ask for ({@link learnTools} reads several pages).
      if (!msg.params?.cursor && !answer.result?.nextCursor) this.knownTools(row).complete = true;
    }
    const unlisted = msg.method ? UNLISTED[msg.method] : undefined;
    if (unlisted && answer?.result && toggleOf(row).tool_allowlist.length > 0) {
      answer = { ...answer, result: { ...answer.result, [unlisted]: [] } };
    }
    return { status: 200, body: answer, session: sent.session };
  }

  /** The remote form: Streamable HTTP with the credential in a header. `raw` null = accepted (a notification). */
  private async viaHttp(
    row: IntegrationRow,
    server: Extract<IntegrationMcpServer, { transport: 'http' }>,
    secret: string | null,
    msg: JsonRpc,
    headers: { session?: string | undefined; protocol?: string | undefined },
    scrub: (s: string) => string,
  ): Promise<{ raw: unknown; session: string | null }> {
    const out: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (secret) {
      out[(server.auth_header ?? 'Authorization').toLowerCase()] = `${server.auth_prefix ?? 'Bearer '}${secret}`;
    }
    if (headers.session) out['mcp-session-id'] = headers.session;
    if (headers.protocol) out['mcp-protocol-version'] = headers.protocol;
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
      return { raw: null, session };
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
    return { raw: await readAnswer(res, msg.id), session };
  }

  /**
   * The stdio form (VM-1058): the message goes over the node channel to the integration's sidecar, which the node
   * starts (or replaces) with this spec. `raw` null = a notification.
   */
  private async viaSidecar(
    row: IntegrationRow,
    server: IntegrationMcpStdioServer,
    secret: string | null,
    msg: JsonRpc,
    scrub: (s: string) => string,
  ): Promise<{ raw: unknown; session: null }> {
    const nodeId = this.sidecarNodeFor(row, server, secret !== null);
    const spec: NodeMcpSidecarSpec = {
      key: row.id,
      name: row.name,
      command: server.command,
      args: [...(server.args ?? [])],
      env: { ...server.env },
      secret_env: secret ? { [server.credential_env ?? 'MCP_TOKEN']: secret } : {},
      memory_mb: server.memory_mb ?? 256,
      idle_s: MCP_SIDECAR_IDLE_S,
    };
    try {
      const raw = await this.sidecars!.send(nodeId, spec, msg as Record<string, unknown>, UPSTREAM_TIMEOUT_MS);
      this.sidecarNode.set(row.id, nodeId);
      return { raw: msg.id === undefined ? null : raw, session: null };
    } catch (err) {
      const e = err instanceof HttpError ? err : null;
      const message = scrub(err instanceof Error ? err.message : String(err));
      throw new HttpError(e?.statusCode ?? 502, e?.code ?? 'unavailable', `MCP server of ${row.name}: ${message}`, {
        reason: (e?.details as { reason?: string } | undefined)?.reason ?? 'integration_failed',
      });
    }
  }

  /**
   * The node for an integration's sidecar: the toggle's node (by name or id), else the one that ran it last while it is
   * connected, else the first connected one (by name). With a credential only nodes whose channel may carry it.
   */
  private sidecarNodeFor(row: IntegrationRow, server: IntegrationMcpStdioServer, credential: boolean): string {
    const nodes = this.sidecars?.nodes() ?? [];
    const usable = nodes.filter((n) => !credential || n.secure);
    if (server.node) {
      const named = nodes.find((n) => n.id === server.node || n.name === server.node);
      if (!named) {
        throw new HttpError(409, 'conflict', `node ${server.node} of the MCP sidecar of ${row.name} is not connected`, {
          reason: 'node_unavailable',
        });
      }
      if (!usable.includes(named)) {
        throw new HttpError(409, 'conflict', `node ${named.name} has no secure channel for the credential`, {
          reason: 'insecure',
        });
      }
      return named.id;
    }
    const last = this.sidecarNode.get(row.id);
    const sticky = last ? usable.find((n) => n.id === last) : undefined;
    const pick = sticky ?? usable[0];
    if (!pick) {
      throw new HttpError(
        409,
        'conflict',
        nodes.length && credential
          ? `no connected node has a secure channel for the credential of ${row.name}`
          : `no connected node can run the MCP sidecar of ${row.name}`,
        { reason: nodes.length && credential ? 'insecure' : 'node_unavailable' },
      );
    }
    return pick.id;
  }

  /** Remembers read-only tools; keeps the ones the caller may use. */
  private filterTools(row: IntegrationRow, tools: unknown[], writes: boolean): unknown[] {
    const ro = this.knownTools(row).readOnly;
    for (const t of tools as { name?: unknown; annotations?: { readOnlyHint?: unknown } }[]) {
      if (typeof t.name !== 'string') continue;
      if (t.annotations?.readOnlyHint === true) ro.add(t.name);
      else ro.delete(t.name);
    }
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
