/**
 * MCP management (task 138, SPEC §13, DESIGN `McpRow` / MCP drawer / project switch matrix): pure helpers — the kind
 * pill of a catalog entry, cost colouring, the edit form ⇄ API body, `KEY=value` lists, and the per-mode lists.
 */
import {
  SESSION_MODES,
  WORK_MODES,
  type Job,
  type McpCheck,
  type McpServer,
  type McpServerCreate,
  type McpServerPatch,
  type SecretInput,
} from '@vibem/shared';
import { ApiError, errorMessage } from '../../lib/api.js';
import type { Tone } from '../../ui/kit.js';

export const MCP_KEY = ['mcp', 'list'] as const;
export const mcpChecksKey = (name: string) => ['mcp', 'checks', name] as const;
export const projectMcpKey = (projectId: string, mode: string) => ['mcp', 'project', projectId, mode] as const;

/** A catalog entry's default modes (`default_modes`): the work modes. */
export { WORK_MODES };
export type WorkModeKey = (typeof WORK_MODES)[number];
/** Session modes with an `mcp.<mode>` list: the scheduled modes plus controller and chat (task 350). */
export const MCP_MODES = SESSION_MODES;
export const PROVIDERS = ['claude', 'codex'] as const;
export const TRANSPORTS = ['stdio', 'http', 'sse'] as const;
export const INSTALL_KINDS = ['npx', 'uvx', 'pip', 'binary', 'preinstalled'] as const;

/** DESIGN `McpRow` kind pill: built-in orange, preinstalled gray, custom blue. */
export function mcpKind(s: Pick<McpServer, 'builtin' | 'install'>): { label: string; tone: Tone } {
  if (s.builtin) return { label: 'built-in', tone: 'gray' };
  if (s.install?.kind === 'preinstalled') return { label: 'preinstalled', tone: 'gray' };
  return { label: 'custom', tone: 'blue' };
}

/** Context cost colour of a tool-schema estimate: cheap (tx2), noticeable (yellow), heavy (red). */
export function tokenTone(tokens: number): Tone {
  if (tokens >= 8000) return 'red';
  if (tokens >= 3000) return 'yellow';
  return 'tx2';
}

/** 950 → "950", 12_400 → "12.4k". */
export function tokensShort(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

/** The nodes an install that ended well elsewhere failed on (`mcp_install` result: `{nodes: {<name>: {ok, error}}}`). */
export function installFailures(job: Pick<Job, 'result'>): { node: string; error: string }[] {
  const nodes = (job.result?.nodes ?? {}) as Record<string, { ok?: boolean; error?: string }>;
  return Object.entries(nodes)
    .filter(([, r]) => r.ok !== true)
    .map(([node, r]) => ({ node, error: r.error ?? 'the check failed' }));
}

/** "Not checkable here" (VM-3083): the node has no run image of the server's project; runs still get the server. */
export const notCheckable = (c: McpCheck) => !c.ok && c.checkable === false;

/** Summary of a server's latest checks: per node ok/failed/not checkable, tools exposed and the largest schema estimate. */
export function checkSummary(
  checks: readonly McpCheck[] | undefined,
  allowlist: readonly string[] = [],
): {
  ok: number;
  failed: number;
  uncheckable: number;
  tools: number | null;
  tokens: number | null;
  latest: McpCheck | null;
} {
  const list = checks ?? [];
  const good = list.filter((c) => c.ok);
  const best = good.reduce<McpCheck | null>((a, c) => (!a || c.schema_tokens > a.schema_tokens ? c : a), null);
  const latest = list.reduce<McpCheck | null>((a, c) => (!a || c.checked_at > a.checked_at ? c : a), null);
  const tools = best
    ? allowlist.length
      ? best.tools.filter((t) => allowlist.includes(t)).length
      : best.tools.length
    : null;
  const uncheckable = list.filter(notCheckable).length;
  return {
    ok: good.length,
    failed: list.length - good.length - uncheckable,
    uncheckable,
    tools,
    tokens: best?.schema_tokens ?? null,
    latest,
  };
}

// ── one value per line ──────────────────────────────────────────────────────────────────────────────────────────────

/** The text of a line written as a JSON string (`"a\\nb"`), else null. */
function quotedLine(line: string): string | null {
  if (!/^".*"$/.test(line)) return null;
  try {
    return JSON.parse(line) as string;
  } catch {
    return null;
  }
}

/** A value on one line of a text field: a JSON string when the plain text would not read back the same (VM-2586). */
const lineOf = (v: string) => (/[\r\n]/.test(v) || v !== v.trim() || quotedLine(v) !== null ? JSON.stringify(v) : v);
const valueOf = (line: string) => quotedLine(line) ?? line;

/** Arguments, one per line; an empty one is `""`. */
export const argsText = (args: readonly string[]) => args.map((a) => (a === '' ? '""' : lineOf(a))).join('\n');
export const parseArgs = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map(valueOf);

// ── KEY=value lists ─────────────────────────────────────────────────────────────────────────────────────────────────

/** `KEY=value` lines (blank lines and `#` comments skipped) → map, with the lines that are not `KEY=value`. */
export function parsePairs(text: string, sep: '=' | ':' = '='): { map: Record<string, string>; bad: string[] } {
  const map: Record<string, string> = {};
  const bad: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(sep);
    const key = i > 0 ? line.slice(0, i).trim() : '';
    if (!key || /\s/.test(key)) bad.push(line);
    else map[key] = valueOf(line.slice(i + 1).trim());
  }
  return { map, bad };
}

export function pairsText(map: Record<string, string>, sep: '=' | ':' = '='): string {
  return Object.entries(map)
    .map(([k, v]) => `${k}${sep === ':' ? ': ' : '='}${lineOf(v)}`)
    .join('\n');
}

/** Vault references in env/header values. */
export function secretRefs(values: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const v of values) for (const m of v.matchAll(/\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g)) out.add(m[1]!);
  return [...out];
}

// ── edit form ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface McpForm {
  name: string;
  /** '' = global, else the project id (project-only server). */
  project: string;
  description: string;
  providers: string[];
  transport: (typeof TRANSPORTS)[number];
  installKind: '' | (typeof INSTALL_KINDS)[number];
  installPackage: string;
  installVersion: string;
  /** The stored install: what the form has no field for (checksums, arch, os, member) stays while the kind does. */
  installStored: McpServer['install'];
  command: string;
  /** One argument per line ({@link argsText}). */
  args: string;
  env: string;
  url: string;
  headers: string;
  /** Comma or newline separated tool names. */
  allowlist: string;
  modes: string[];
  enabled: boolean;
  notes: string;
  /**
   * Env vars / headers whose secret is pasted or picked in the drawer (inline secrets, task VM-67): sent as
   * `{"value"}` / `{"secret"}`, stored by the master as `{{secret:…}}`. They override a same-named text line.
   */
  pending: PendingSecret[];
}

export interface PendingSecret {
  field: 'env' | 'headers';
  key: string;
  input: Exclude<SecretInput, string>;
}

/** What is typed under "Add a secret variable / header" and not yet added with its own button. */
export interface SecretDraft {
  field: 'env' | 'headers';
  key: string;
  value: SecretInput | null;
}

const draftKeyOk = (d: SecretDraft) =>
  (d.field === 'env' ? /^[A-Za-z_][A-Za-z0-9_]{0,127}$/ : /^[A-Za-z0-9-]{1,128}$/).test(d.key);

/** The pending secret a complete draft stands for; null while something is missing. */
export function draftSecret(d: SecretDraft | null): PendingSecret | null {
  if (!d?.value || !draftKeyOk(d)) return null;
  return { field: d.field, key: d.key, input: typeof d.value === 'string' ? { secret: d.value } : d.value };
}

/** The pending secrets with `add` in place of one for the same variable or header. */
export function addPending(pending: readonly PendingSecret[], add: PendingSecret): PendingSecret[] {
  return [...pending.filter((p) => !(p.field === add.field && p.key === add.key)), add];
}

/** The form a save sends (VM-2587): a complete draft counts as added, so Save never drops a typed secret. */
export function withDraft(f: McpForm, d: SecretDraft | null): McpForm {
  const add = draftSecret(d);
  return add ? { ...f, pending: addPending(f.pending, add) } : f;
}

/** Why a half-filled draft stops the save; null when it is empty or complete. */
export function draftProblem(d: SecretDraft | null): string | null {
  if (!d || (!d.key && !d.value) || draftSecret(d)) return null;
  const what = d.field === 'env' ? 'Secret variable' : 'Secret header';
  if (!d.key) return `${what}: give it a name, or cancel it.`;
  if (!draftKeyOk(d)) {
    return d.field === 'env'
      ? `${what}: the name takes letters, digits and "_", and does not start with a digit.`
      : `${what}: the name takes letters, digits and "-".`;
  }
  return `${what} ${d.key}: paste or pick its value, or cancel it.`;
}

/** The text pairs plus the pending secrets of `field` (pending entries win). */
function withPending(
  f: McpForm,
  field: 'env' | 'headers',
  map: Record<string, string>,
): Record<string, string | SecretInput> {
  const out: Record<string, string | SecretInput> = { ...map };
  for (const p of f.pending) if (p.field === field) out[p.key] = p.input;
  return out;
}

export function mcpForm(s?: McpServer): McpForm {
  return {
    name: s?.name ?? '',
    project: s?.scope === 'project' ? (s.project_id ?? '') : '',
    description: s?.description ?? '',
    providers: s ? [...s.providers] : ['claude', 'codex'],
    transport: (s?.transport as McpForm['transport']) ?? 'stdio',
    installKind: (s?.install?.kind as McpForm['installKind']) ?? '',
    installPackage: s?.install?.package ?? '',
    installVersion: s?.install?.version ?? '',
    installStored: s?.install ?? null,
    command: s?.command ?? '',
    args: argsText(s?.args ?? []),
    env: pairsText(s?.env ?? {}),
    url: s?.url ?? '',
    headers: pairsText(s?.headers ?? {}, ':'),
    allowlist: (s?.tool_allowlist ?? []).join(', '),
    modes: [...(s?.default_modes ?? [])],
    enabled: s?.enabled ?? true,
    notes: s?.notes ?? '',
    pending: [],
  };
}

const list = (text: string) =>
  text
    .split(/[\n,]/)
    .map((t) => t.trim())
    .filter(Boolean);

/** Problems the form can tell before the master does. */
export function formProblems(f: McpForm, _creating: boolean): string[] {
  const out: string[] = [];
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(f.name)) {
    out.push('Name: lowercase letters, digits, "_" and "-" (max 64).');
  }
  if (f.providers.length === 0) out.push('Pick at least one provider.');
  if (f.transport === 'stdio') {
    if (!f.command.trim()) out.push('A stdio server needs a command.');
    if (f.installKind && f.installKind !== 'preinstalled' && f.installKind !== 'binary' && !f.installVersion.trim()) {
      out.push('Installs need a pinned version.');
    }
    if (f.installKind && f.installKind !== 'preinstalled' && !f.installPackage.trim())
      out.push('Installs need a package.');
  } else if (!/^https?:\/\/\S+$/.test(f.url.trim())) out.push('An http/sse server needs an http(s) URL.');
  const env = parsePairs(f.env);
  if (env.bad.length) out.push(`Env lines must be KEY=value: ${env.bad[0]}`);
  const headers = parsePairs(f.headers, ':');
  if (headers.bad.length) out.push(`Header lines must be Name: value: ${headers.bad[0]}`);
  return out;
}

/** What a stored install has and the form does not show. */
export function hiddenInstall(i: NonNullable<McpServer['install']>): Partial<NonNullable<McpServer['install']>> {
  const { kind: _kind, package: _package, version: _version, ...rest } = i;
  return rest;
}

/** Writable fields of the form, transport-dependent (stdio: command/args/env/install; http/sse: url/headers). */
function fields(f: McpForm): McpServerPatch {
  const stdio = f.transport === 'stdio';
  return {
    transport: f.transport,
    description: f.description.trim(),
    providers: f.providers as McpServerPatch['providers'],
    command: stdio ? f.command.trim() : null,
    args: stdio ? parseArgs(f.args) : [],
    env: withPending(f, 'env', parsePairs(f.env).map) as McpServerPatch['env'],
    url: stdio ? null : f.url.trim(),
    headers: stdio ? {} : (withPending(f, 'headers', parsePairs(f.headers, ':').map) as McpServerPatch['headers']),
    install:
      stdio && f.installKind
        ? {
            ...(f.installStored?.kind === f.installKind ? hiddenInstall(f.installStored) : {}),
            kind: f.installKind,
            ...(f.installPackage.trim() ? { package: f.installPackage.trim() } : {}),
            ...(f.installVersion.trim() ? { version: f.installVersion.trim() } : {}),
          }
        : null,
    tool_allowlist: list(f.allowlist),
    default_modes: f.modes as McpServerPatch['default_modes'],
    enabled: f.enabled,
    notes: f.notes.trim(),
  };
}

export function createBody(f: McpForm): McpServerCreate {
  return { name: f.name.trim(), ...fields(f), ...(f.project ? { project: f.project } : {}) } as McpServerCreate;
}

/**
 * Changed fields of an existing server: what the form gives now against what it gave when it was opened, so a stored
 * value the form reads differently is never sent unless its field was edited (VM-2586). Built-ins keep transport,
 * command, args, url and install (the master refuses them), so those are never sent for one.
 */
export function patchBody(f: McpForm, s: McpServer): McpServerPatch {
  const next = fields(f) as Record<string, unknown>;
  const cur = fields(mcpForm(s)) as Record<string, unknown>;
  const locked = s.builtin ? new Set(['transport', 'command', 'args', 'url', 'install']) : new Set<string>();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (locked.has(k)) continue;
    if (JSON.stringify(v) !== JSON.stringify(cur[k])) out[k] = v;
  }
  // A rename (task VM-104): owner-defined entries only; config mcp lists follow on the master.
  if (!s.builtin && f.name.trim() && f.name.trim() !== s.name) out.name = f.name.trim();
  return out as McpServerPatch;
}

// ── check all ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Checks the servers one after the other; what failed, a line each. Without a connected node none can be checked: it
 * stops there and says so once (VM-3014).
 */
export async function checkEach(
  names: readonly string[],
  check: (name: string) => Promise<unknown>,
): Promise<string[]> {
  const failures: string[] = [];
  for (const name of names) {
    try {
      await check(name);
    } catch (err) {
      const reason = err instanceof ApiError && (err.details as { reason?: string } | undefined)?.reason;
      if (reason === 'node_unavailable') return [...failures, errorMessage(err)];
      failures.push(`${name}: ${errorMessage(err)}`);
    }
  }
  return failures;
}

// ── project matrix ──────────────────────────────────────────────────────────────────────────────────────────────────

/** The mode's list with `name` switched on or off (order kept, new names appended). */
export function toggled(listNow: readonly string[], name: string, on: boolean): string[] {
  const without = listNow.filter((n) => n !== name);
  return on ? [...without, name] : without;
}

/** Servers a project can switch: enabled-or-not catalog entries that are global or this project's own. */
export function projectServers(all: readonly McpServer[], projectId: string): McpServer[] {
  return all
    .filter((s) => s.scope === 'global' || s.project_id === projectId)
    .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
}
