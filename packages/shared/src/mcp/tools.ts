/**
 * Built-in MCP server `vibem-mcp` (SPEC §13.1, task 144): its tools are generated from the same route table as the
 * API and the CLI — one tool per operation an owner, controller or run token may call, named in snake_case
 * (`createTask` → `create_task`), grouped by the route's tag (`tasks`, `inbox`, `memory`, …) for allowlists. Input:
 * the path params as top-level properties plus optional `query` and `body` objects; the call goes through the normal
 * API with the session's token, so scope rules are exactly the API's.
 */
import { z } from 'zod';
import { routes, type OperationId } from '../api/routes.js';
import type { RouteDef, RouteScope } from '../api/route.js';
import { parseTokenScope } from '../schemas/token.js';
import { TASK_REF_PATTERN, ULID_PATTERN } from '../schemas/common.js';
import { allowAllOpens, dangerModeOpens } from '../config/danger.js';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  operationId: OperationId;
  group: string;
  /** The route's scopes (who may call it), for listing only the tools the caller can use. */
  scopes: readonly RouteScope[];
  /** Destructive for controllers (task 147): takes a `confirm` argument (the owner's approval inbox item id). */
  destructive: boolean;
}

/** Description of the `confirm` argument of destructive tools (task 147). */
export const CONFIRM_ARG_DESCRIPTION =
  "Controllers only: id of the owner's approval inbox item (returned by an earlier 409 confirmation_required) once the owner approved it";

/** Description of the `why` argument of writes (task VM-1767). */
export const WHY_ARG_DESCRIPTION = 'Why, if owner-only';

/** The kind of token a session holds; `global_controller` = `controller:global`. */
export type McpCaller = 'owner' | 'controller' | 'global_controller' | 'run';

/**
 * The caller kind of a token scope (`owner`, `controller:<project>`, `controller:global`, `run:<id>`); undefined for
 * node/join tokens and unknown scopes (the HTTP endpoint refuses them; stdio then lists everything and the API decides).
 */
export function mcpCallerFromScope(scope: string | null | undefined): McpCaller | undefined {
  const parsed = scope ? parseTokenScope(scope) : undefined;
  switch (parsed?.kind) {
    case 'owner':
      return 'owner';
    case 'controller':
      return parsed.project === null ? 'global_controller' : 'controller';
    case 'run':
      return 'run';
    default:
      return undefined;
  }
}

/** Whether a caller kind may call a tool — the same rule as the master's `scopeAllows` (the API stays the guard). */
export function mcpCallerAllowed(caller: McpCaller, scopes: readonly RouteScope[]): boolean {
  if (caller === 'global_controller') return scopes.includes('controller') || scopes.includes('global_controller');
  return scopes.includes(caller);
}

/**
 * Tags never exposed: logins and token/secret management stay with the owner's UI/CLI (a model holding a token must
 * not mint more), node/run plumbing has its own channels.
 */
export const MCP_EXCLUDED_GROUPS: readonly string[] = ['auth', 'tokens', 'secrets'];
/** Operations that take a raw body or stream, or are not meant for agents. */
// `previewRun` (task VM-499) feeds the web's Start run confirm; sessions start runs directly and read the refusal.
// `integrationMcp` (VM-821) is the proxy to an integration's own MCP server: runs reach it as an MCP server of its own.
const EXCLUDED_OPS = new Set<string>([
  'uploadArtifact',
  // Raw body (VM-2106); vibem-mcp sends `{path}` attachments inline.
  'uploadAttachment',
  // Raw body, owner only (VM-2833).
  'importProjectFolder',
  'setDangerSwitch',
  'lookupTasks',
  'previewRun',
  'integrationMcp',
  // A zip of up to 2 GiB (VM-3094): `vibem ci artifact get` unpacks it; the op ci.artifacts lists it.
  'getCiArtifactZip',
]);

export function snakeName(operationId: string): string {
  return operationId.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

/**
 * First sentence of the summary without a trailing parenthetical, at most ~160 characters (tool descriptions cost
 * context in every session). Parentheses inside the sentence stay (`Pin the pending (changed) host key …`).
 */
export function terse(summary: string): string {
  const first = summary.split(/(?<=[.;])\s/)[0] ?? summary;
  const s = first.replace(/[.;]$/, '').replace(/\s+\([^()]*\)$/, '');
  return s.length > 160 ? `${s.slice(0, 157)}…` : s;
}

const CONFIRM_NOTE = ' (controllers: owner confirms)';

/** A destructive tool's description says that controllers need the owner's confirmation (still ≤ 160 characters). */
function confirmNote(description: string): string {
  const room = 160 - CONFIRM_NOTE.length;
  return `${description.length > room ? `${description.slice(0, room - 1)}…` : description}${CONFIRM_NOTE}`;
}

/**
 * Drops the safe-integer bounds zod puts on every `.int()` (`maximum: 9007199254740991`): they say nothing a model
 * needs and cost context in every session (task VM-1892).
 */
function dropSafeIntBounds(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) dropSafeIntBounds(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const o = node as Record<string, unknown>;
  if (o.maximum === Number.MAX_SAFE_INTEGER) delete o.maximum;
  if (o.minimum === Number.MIN_SAFE_INTEGER) delete o.minimum;
  for (const v of Object.values(o)) dropSafeIntBounds(v);
}

/** Id patterns a model reads better as a word (the API checks the pattern). */
const PATTERN_WORDS: Record<string, string> = {
  [ULID_PATTERN.source]: 'ULID',
  [TASK_REF_PATTERN.source]: 'task key or ULID',
};

/** Text limits from this size up (`TEXT_LIMITS.long`, 64 KiB) tell a model nothing; the API still enforces them. */
const MAX_LENGTH_SHOWN = 65_536;

/**
 * Compacts what zod emits without changing what it accepts for a model (task VM-1919: the lean controller set stays
 * under its token budget): a nullable `{anyOf: [X, {type: 'null'}]}` becomes X with `type: [t, 'null']` (and `null`
 * in X's `enum`), long-text `maxLength`s go and the ULID / task-reference patterns become a short description. The API validates every call with the zod schema anyway.
 */
function compactSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (!node || typeof node !== 'object') return node;
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) o[k] = compactSchema(v);
  if (typeof o.maxLength === 'number' && o.maxLength >= MAX_LENGTH_SHOWN) delete o.maxLength;
  const word = typeof o.pattern === 'string' ? PATTERN_WORDS[o.pattern] : undefined;
  if (word) {
    delete o.pattern;
    o.description ??= word;
  }
  const { anyOf: any, ...rest } = o;
  if (Array.isArray(any) && any.length === 2) {
    const isNull = (s: unknown) =>
      !!s && typeof s === 'object' && Object.keys(s).length === 1 && (s as { type?: unknown }).type === 'null';
    const other = (isNull(any[1]) ? any[0] : isNull(any[0]) ? any[1] : null) as Record<string, unknown> | null;
    if (other && typeof other.type === 'string' && !('const' in other) && !Object.keys(rest).some((k) => k in other)) {
      return {
        ...rest,
        ...other,
        type: [other.type, 'null'],
        ...(Array.isArray(other.enum) ? { enum: [...(other.enum as unknown[]), null] } : {}),
      };
    }
  }
  return o;
}

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete out.$schema;
  dropSafeIntBounds(out);
  return compactSchema(out) as Record<string, unknown>;
}

function inputSchema(def: RouteDef): Record<string, unknown> {
  const out = baseInputSchema(def);
  const properties = out.properties as Record<string, unknown>;
  // Task VM-1767: an owner-only write of a session becomes an owner_action card that shows this reason.
  if (def.method !== 'GET') properties.why = { type: 'string', description: WHY_ARG_DESCRIPTION };
  if (def.destructive) properties.confirm = { type: 'string', description: CONFIRM_ARG_DESCRIPTION };
  return out;
}

function baseInputSchema(def: RouteDef): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (def.params) {
    const p = jsonSchema(def.params) as { properties?: Record<string, unknown> };
    for (const [k, v] of Object.entries(p.properties ?? {})) {
      properties[k] = v;
      required.push(k);
    }
  }
  if (def.query) properties.query = jsonSchema(def.query);
  if (def.body) {
    properties.body = jsonSchema(def.body);
    if (!def.body.safeParse(undefined).success) required.push('body');
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

export interface McpToolFilter {
  /** Only these groups (route tags), e.g. `['tasks', 'inbox', 'memory']`; empty/absent = all. */
  groups?: readonly string[];
  /** Only these tool names (snake_case) — combined with `groups` as a union. */
  tools?: readonly string[];
  /** Only the tools this caller kind may call (SPEC §13.1 "same scopes as the API"); absent = no scope filter. */
  caller?: McpCaller;
  /**
   * A controller with the `allow_all` preset on (task VM-290): its list also has the owner-only tools the switch
   * opens (not the never-list). The API decides each call (a project controller only for its own project).
   */
  allowAll?: boolean;
  /** The global controller while danger mode is on (task VM-472): every owner-only tool but danger mode's never-list. */
  dangerMode?: boolean;
}

/** Whether `allow_all` opens this owner-only tool to a controller caller. */
function openedByAllowAll(caller: McpCaller, tool: McpTool): boolean {
  if (caller !== 'controller' && caller !== 'global_controller') return false;
  return tool.scopes.includes('owner') && allowAllOpens(routes[tool.operationId]);
}

/** Whether danger mode opens this owner-only tool to the global controller (task VM-472). */
function openedByDangerMode(caller: McpCaller, tool: McpTool): boolean {
  return caller === 'global_controller' && tool.scopes.includes('owner') && dangerModeOpens(routes[tool.operationId]);
}

/**
 * A minimal call of the write tools models get wrong most (VM-1770: create_task, create_memory and bulk_tasks calls
 * guessed without the schema), appended to their description: Claude Code's tool search shows descriptions, not
 * schemas, so a model sees the shape before it loads the tool. Kept to the required fields plus one common one.
 */
export const MCP_TOOL_EXAMPLES: Readonly<Record<string, Record<string, unknown>>> = {
  create_task: { id: '<project>', body: { title: 'Fix login', description: '…' } },
  update_task: { id: 'APP-12', body: { priority: 1 } },
  bulk_tasks: { body: { ops: [{ op: 'create', project_id: '<project ULID>', task: { title: '…' } }] } },
  create_memory: { id: '<project>', body: { kind: 'decision', title: '…', body: '…' } },
  update_memory: { id: '<memory ULID>', body: { body: '…' } },
  create_inbox_item: { body: { type: 'question', title: '…', options: [{ key: 'a', label: '…' }] } },
  answer_inbox_item: { id: '<item ULID>', body: { option: 'a' } },
  add_inbox_message: { id: '<item ULID>', body: { text: '…' } },
};

/** The description with the tool's example call, if it has one. */
function withExample(name: string, description: string): string {
  const example = MCP_TOOL_EXAMPLES[name];
  return example ? `${description}. E.g. ${JSON.stringify(example)}` : description;
}

let cache: McpTool[] | undefined;

/** Drops the cached tool list (tests that change `routes` in a reused vitest worker, task VM-1490). */
export function resetMcpToolsCache(): void {
  cache = undefined;
}

/** Every tool an owner/controller token can use (cached; schemas are built once per process). */
/** `DEPRECATED (removed in …; use …): <summary>`, the summary shortened so the whole stays within 160 characters. */
function deprecatedDescription(d: NonNullable<RouteDef['deprecated']>, base: string): string {
  const prefix = `DEPRECATED (removed in v${d.removal_version}, ${d.removal_date}; use ${d.use}): `;
  const room = 160 - prefix.length;
  return prefix + (base.length <= room ? base : `${base.slice(0, Math.max(0, room - 1)).trimEnd()}…`);
}

export function allMcpTools(): McpTool[] {
  if (cache) return cache;
  const out: McpTool[] = [];
  for (const [id, def] of Object.entries(routes) as [OperationId, RouteDef][]) {
    const group = def.tags[0] ?? 'other';
    if (MCP_EXCLUDED_GROUPS.includes(group) || EXCLUDED_OPS.has(id)) continue;
    // Owner, controller and run tokens use the tools; node/join/public-only plumbing is left out.
    if (!def.scopes.some((s) => s === 'owner' || s === 'controller' || s === 'global_controller' || s === 'run'))
      continue;
    const base = def.destructive ? confirmNote(terse(def.summary)) : terse(def.summary);
    out.push({
      name: snakeName(id),
      // Deprecated routes (task VM-862) say when they go and what replaces them.
      description: def.deprecated ? deprecatedDescription(def.deprecated, base) : withExample(snakeName(id), base),
      inputSchema: inputSchema(def),
      operationId: id,
      group,
      scopes: def.scopes,
      destructive: def.destructive !== undefined,
    });
  }
  cache = out;
  return out;
}

export function mcpTools(filter: McpToolFilter = {}): McpTool[] {
  const groups = filter.groups?.filter(Boolean) ?? [];
  const names = filter.tools?.filter(Boolean) ?? [];
  const caller = filter.caller;
  const all = caller
    ? allMcpTools().filter(
        (t) =>
          mcpCallerAllowed(caller, t.scopes) ||
          (filter.allowAll === true && openedByAllowAll(caller, t)) ||
          (filter.dangerMode === true && openedByDangerMode(caller, t)),
      )
    : allMcpTools();
  if (groups.length === 0 && names.length === 0) return all;
  return all.filter((t) => groups.includes(t.group) || names.includes(t.name));
}

/** Parses `VIBEM_MCP_TOOLS` (`tasks,inbox,create_memory`): known group names are groups, the rest tool names. */
export function parseToolFilter(raw: string | undefined): McpToolFilter {
  const items = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  const known = new Set(allMcpTools().map((t) => t.group));
  return { groups: items.filter((i) => known.has(i)), tools: items.filter((i) => !known.has(i)) };
}

/** Query fields a tool call never sends (VM-892): a log follow streams until the client hangs up. */
const MCP_DROPPED_QUERY: readonly string[] = ['follow'];

/** Tool arguments → the client call input (`{params, query, body}`). */
export function toCallInput(
  tool: McpTool,
  args: Record<string, unknown> = {},
): {
  params?: Record<string, unknown>;
  query?: unknown;
  body?: unknown;
} {
  const def = routes[tool.operationId] as RouteDef;
  const params: Record<string, unknown> = {};
  for (const k of Object.keys((def.params?.shape as Record<string, unknown> | undefined) ?? {})) {
    if (args[k] !== undefined) params[k] = args[k];
  }
  return {
    ...(def.params ? { params } : {}),
    ...(args.query !== undefined ? { query: withoutDropped(args.query) } : {}),
    ...(args.body !== undefined ? { body: args.body } : {}),
  };
}

function withoutDropped(query: unknown): unknown {
  if (!query || typeof query !== 'object' || Array.isArray(query)) return query;
  return Object.fromEntries(Object.entries(query).filter(([k]) => !MCP_DROPPED_QUERY.includes(k)));
}

/** Rough context cost of a tool list in tokens (JSON size / 4), reported by the MCP check (§13). */
export function toolsContextCost(tools: readonly McpTool[]): number {
  const json = JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  return Math.ceil(json.length / 4);
}
