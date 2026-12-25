/**
 * Parsers for `POST /mcp/import` (task 136): Claude Code `.mcp.json` (`{"mcpServers": {...}}` or the bare map) and
 * the `[mcp_servers.<name>]` tables of a Codex `config.toml`. The TOML reader covers what those blocks use — tables,
 * strings (basic and literal), integers, booleans, string arrays (also multi-line) and inline tables of strings —
 * and reports anything else with its line number instead of guessing.
 *
 * The snippet arrives as it was pasted, also with values the vault knows (VM-2870): `clean` takes those out of everything
 * but the env and header values, which the import moves to the vault.
 */
import { MCP_NAME_PATTERN, type McpServerCreate } from '@vibem/shared';
import { HttpError } from '../errors.js';

export interface ParsedImport {
  format: 'claude' | 'codex';
  servers: McpServerCreate[];
  skipped: { name: string; reason: string }[];
}

/** Takes known secret values out of every string of a JSON value (`Redactor.redactValues`). */
type Clean = <T>(value: T) => T;

export function parseMcpImport(
  text: string,
  format?: 'claude' | 'codex',
  clean: Clean = (value) => value,
): ParsedImport {
  const fmt = format ?? (/^\s*[{]/.test(text) ? 'claude' : 'codex');
  const parse = fmt === 'claude' ? parseClaude : parseCodex;
  try {
    return parse(text, clean);
  } catch (err) {
    const safe = clean(text);
    if (safe === text) throw err;
    // The message quotes the text, perhaps a part of a secret: the cleaned text's error instead.
    parse(safe, clean);
    throw HttpError.badRequest('the snippet cannot be parsed near a value that is a stored secret');
  }
}

/** Fields whose values may be secrets: kept as pasted, only their keys are cleaned. */
const VALUE_FIELDS = ['env', 'headers', 'http_headers'];

function cleanDef(def: Record<string, unknown>, clean: Clean): Record<string, unknown> {
  const out = { ...clean(def) };
  for (const field of VALUE_FIELDS) {
    const values = def[field];
    if (isRecord(values)) out[field] = Object.fromEntries(Object.entries(values).map(([k, v]) => [clean(k), v]));
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
const stringMap = (v: unknown): Record<string, string> | undefined =>
  isRecord(v) && Object.values(v).every((x) => typeof x === 'string') ? (v as Record<string, string>) : undefined;

function parseClaude(text: string, clean: Clean): ParsedImport {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw HttpError.badRequest(`not valid JSON: ${(err as Error).message}`);
  }
  const map = isRecord(doc) && isRecord(doc.mcpServers) ? doc.mcpServers : doc;
  if (!isRecord(map)) throw HttpError.badRequest('expected {"mcpServers": {...}} or a map of servers');
  const out: ParsedImport = { format: 'claude', servers: [], skipped: [] };
  for (const [key, pasted] of Object.entries(map)) {
    const rawName = clean(key);
    const name = normaliseName(rawName);
    if (!name || !isRecord(pasted)) {
      out.skipped.push({ name: rawName, reason: name ? 'not an object' : 'invalid name' });
      continue;
    }
    const def = cleanDef(pasted, clean);
    const type = typeof def.type === 'string' ? def.type : def.url ? 'http' : 'stdio';
    if (type === 'stdio') {
      if (typeof def.command !== 'string') {
        out.skipped.push({ name, reason: 'stdio server without command' });
        continue;
      }
      out.servers.push({
        name,
        transport: 'stdio',
        command: def.command,
        args: strings(def.args) ?? [],
        env: stringMap(def.env) ?? {},
      });
    } else if (type === 'http' || type === 'sse') {
      if (typeof def.url !== 'string') {
        out.skipped.push({ name, reason: `${type} server without url` });
        continue;
      }
      out.servers.push({ name, transport: type, url: def.url, headers: stringMap(def.headers) ?? {} });
    } else {
      out.skipped.push({ name, reason: `unsupported type ${type}` });
    }
  }
  return out;
}

function parseCodex(text: string, clean: Clean): ParsedImport {
  const tables = parseToml(text);
  const out: ParsedImport = { format: 'codex', servers: [], skipped: [] };
  const servers = tables.get('mcp_servers');
  if (!servers || servers.size === 0) throw HttpError.badRequest('no [mcp_servers.<name>] tables found');
  for (const [key, pasted] of servers) {
    const rawName = clean(key);
    const def = cleanDef(pasted, clean);
    const name = normaliseName(rawName);
    if (!name) {
      out.skipped.push({ name: rawName, reason: 'invalid name' });
      continue;
    }
    if (def.enabled === false) {
      out.skipped.push({ name, reason: 'disabled in the source config' });
      continue;
    }
    const tools = strings(def.enabled_tools) ?? [];
    if (typeof def.command === 'string') {
      const env: Record<string, string> = { ...(stringMap(def.env) ?? {}) };
      // env_vars forwards variables of the parent env: they become run-env references.
      for (const v of strings(def.env_vars) ?? []) env[v] ??= `\${${v}}`;
      out.servers.push({
        name,
        transport: 'stdio',
        command: def.command,
        args: strings(def.args) ?? [],
        env,
        ...(tools.length ? { tool_allowlist: tools } : {}),
      });
    } else if (typeof def.url === 'string') {
      const headers: Record<string, string> = { ...(stringMap(def.http_headers) ?? {}) };
      for (const [h, v] of Object.entries(stringMap(def.env_http_headers) ?? {})) headers[h] = `\${${v}}`;
      if (typeof def.bearer_token_env_var === 'string')
        headers.Authorization = `Bearer \${${def.bearer_token_env_var}}`;
      out.servers.push({
        name,
        transport: 'http',
        url: def.url,
        headers,
        ...(tools.length ? { tool_allowlist: tools } : {}),
      });
    } else {
      out.skipped.push({ name, reason: 'neither command nor url' });
    }
  }
  return out;
}

/** Lowercased server name if it fits {@link MCP_NAME_PATTERN} (`My_Server` → `my_server`). */
function normaliseName(raw: string): string | undefined {
  const name = raw.trim().toLowerCase();
  return MCP_NAME_PATTERN.test(name) ? name : undefined;
}

// ── Minimal TOML ──────────────────────────────────────────────────────────────────────────────────────────────────

type TomlValue = string | number | boolean | string[] | Record<string, string>;
/** `[a.b]` tables of interest: first segment → second segment → keys (a third segment is an inline sub-table). */
type Tables = Map<string, Map<string, Record<string, TomlValue>>>;

function parseToml(text: string): Tables {
  const tables: Tables = new Map();
  let current: Record<string, TomlValue> | undefined;
  let sub: { table: Record<string, TomlValue>; key: string } | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]!).trim();
    if (line === '') continue;
    const fail = (why: string): never => {
      throw HttpError.badRequest(`config.toml line ${i + 1}: ${why}`);
    };
    const header = /^\[([^[\]]+)\]$/.exec(line);
    if (header) {
      const path = splitKey(header[1]!, fail);
      current = undefined;
      sub = undefined;
      if (path[0] !== 'mcp_servers' || path.length < 2 || path.length > 3) continue; // other tables are ignored
      const servers = tables.get(path[0]) ?? new Map<string, Record<string, TomlValue>>();
      tables.set(path[0], servers);
      const server = servers.get(path[1]!) ?? {};
      servers.set(path[1]!, server);
      if (path.length === 2) current = server;
      else {
        const table: Record<string, string> = {};
        server[path[2]!] = table;
        sub = { table: server, key: path[2]! };
      }
      continue;
    }
    if (/^\[\[/.test(line)) fail('arrays of tables are not supported');
    const eq = line.indexOf('=');
    if (eq < 0) fail('expected key = value');
    const key = splitKey(line.slice(0, eq).trim(), fail);
    if (key.length !== 1) fail('dotted keys are not supported');
    let raw = line.slice(eq + 1).trim();
    // Multi-line arrays: join until the brackets balance.
    while (raw.startsWith('[') && !balanced(raw) && i + 1 < lines.length) raw += ` ${stripComment(lines[++i]!).trim()}`;
    const value = parseValue(raw, fail);
    if (sub) {
      if (typeof value !== 'string') fail(`${sub.key}.${key[0]} must be a string`);
      (sub.table[sub.key] as Record<string, string>)[key[0]!] = value as string;
    } else if (current) current[key[0]!] = value;
  }
  return tables;
}

function stripComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

function balanced(s: string): boolean {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '[') depth++;
    else if (c === ']') depth--;
  }
  return depth === 0;
}

function splitKey(key: string, fail: (why: string) => never): string[] {
  const parts: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let pos = 0;
  while (pos < key.length) {
    re.lastIndex = pos;
    const m = re.exec(key);
    if (!m) fail(`invalid key ${key}`);
    parts.push(m![1] !== undefined ? (JSON.parse(`"${m![1]}"`) as string) : (m![2] ?? m![3]!));
    pos = re.lastIndex;
    if (m![4] === '') break;
  }
  return parts;
}

function parseValue(raw: string, fail: (why: string) => never): TomlValue {
  const [value, rest] = readValue(raw, fail);
  if (rest.trim() !== '') fail(`unexpected ${rest.trim().slice(0, 20)}`);
  return value;
}

function readValue(s: string, fail: (why: string) => never): [TomlValue, string] {
  s = s.trimStart();
  if (s.startsWith('"""') || s.startsWith("'''")) fail('multi-line strings are not supported');
  if (s.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(s);
    if (!m) fail('unterminated string');
    try {
      return [JSON.parse(`"${m![1]}"`) as string, s.slice(m![0].length)];
    } catch {
      return fail('invalid escape in string');
    }
  }
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    if (end < 0) fail('unterminated string');
    return [s.slice(1, end), s.slice(end + 1)];
  }
  if (s.startsWith('[')) {
    const items: string[] = [];
    let rest = s.slice(1).trimStart();
    while (!rest.startsWith(']')) {
      const [item, after] = readValue(rest, fail);
      if (typeof item !== 'string') fail('only arrays of strings are supported');
      items.push(item as string);
      rest = after.trimStart();
      if (rest.startsWith(',')) rest = rest.slice(1).trimStart();
      else if (!rest.startsWith(']')) fail('expected , or ] in array');
    }
    return [items, rest.slice(1)];
  }
  if (s.startsWith('{')) {
    const table: Record<string, string> = {};
    let rest = s.slice(1).trimStart();
    while (!rest.startsWith('}')) {
      const eq = rest.indexOf('=');
      if (eq < 0) fail('expected key = value in inline table');
      const key = splitKey(rest.slice(0, eq).trim(), fail);
      const [item, after] = readValue(rest.slice(eq + 1), fail);
      if (typeof item !== 'string') fail('only string values are supported in inline tables');
      table[key.join('.')] = item as string;
      rest = after.trimStart();
      if (rest.startsWith(',')) rest = rest.slice(1).trimStart();
      else if (!rest.startsWith('}')) fail('expected , or } in inline table');
    }
    return [table, rest.slice(1)];
  }
  const m = /^(true|false|[+-]?\d+)/.exec(s);
  if (!m) return fail(`unsupported value ${s.slice(0, 20)}`);
  const v = m[1]!;
  return [v === 'true' ? true : v === 'false' ? false : Number(v), s.slice(v.length)];
}
