/**
 * MCP config rendering (SPEC §13, task 40): the servers enabled for a run become Claude Code's `.mcp.json`
 * (`--mcp-config <file>`) or the `[mcp_servers.*]` of Codex's config — passed as `-c mcp_servers.<name>={…}` overrides
 * (`overrides`, task 292) so the account's `CODEX_HOME` is never written; `content` is the same as a `config.toml`.
 *
 * No secret is ever written into these files. A server's `env` values are literals or `${VAR}` references to the run
 * env; they are resolved into `env` of the result (added to the provider CLI's process env) and the file only names
 * them: Claude expands `"K": "${K}"` itself, Codex forwards `env_vars = ["K"]`. A server whose references cannot be
 * resolved (e.g. gitea without a git token), that is not meant for the provider, or whose transport the provider
 * cannot use is skipped with a reason.
 *
 * Task 136: `{{secret:NAME}}` (a vault secret the node received with the session env, task 214) is the same as
 * `${NAME}`. Headers of http/sse servers may carry references too: Claude expands them in `headers`; Codex gets
 * `bearer_token_env_var` (`Authorization: Bearer ${X}`), `env_http_headers` (a whole-value `${X}`) or literal
 * `http_headers`. A tool allowlist becomes Codex's `enabled_tools`; Claude Code has no per-server allowlist in
 * `.mcp.json`, so the result lists `allowed_tools` (`mcp__<server>__<tool>`) for the adapter's `--allowedTools`.
 *
 * opencode (task VM-1154, the harness of the `gemini`/`openrouter` providers) takes the servers inline: `opencode` is
 * the `mcp` and `tools` objects of its config (`OPENCODE_CONFIG_CONTENT`, `AgentRunSpec.opencodeConfig`). A stdio
 * server is `{type: 'local', command: [cmd, ...args], environment: {K: '{env:K}'}}`, an http/sse one `{type: 'remote',
 * url, headers}` with `${X}` written as opencode's `{env:X}`; an allowlist is `tools: {'<server>_*': false,
 * '<server>_<tool>': true}` (the last matching key wins; checked with opencode 2.4.5). The `providers` list of a server
 * picks between Claude and Codex, so opencode takes every server of the run.
 */
export interface McpServerSpec {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string | null;
  args: readonly string[];
  url?: string | null;
  env: Readonly<Record<string, string>>;
  providers: readonly string[];
  headers?: Readonly<Record<string, string>>;
  tool_allowlist?: readonly string[];
}

export type McpFormat = 'claude' | 'codex' | 'opencode';

/** opencode's config parts for the servers (VM-1154). */
export interface OpencodeMcpConfig {
  mcp: Record<string, Record<string, unknown>>;
  tools: Record<string, boolean>;
}

export interface RenderedMcpConfig {
  format: 'json' | 'toml';
  content: string;
  /** Env the provider CLI needs for the rendered servers (resolved values; never logged). */
  env: Record<string, string>;
  servers: string[];
  skipped: { name: string; reason: string }[];
  /** Claude only: `mcp__<server>__<tool>` of servers with an allowlist (Codex has them in the file). */
  allowed_tools: string[];
  /** Codex only: the servers as `-c` config overrides (`mcp_servers.<name>={…}`, task 292); [] for Claude. */
  overrides: string[];
  /** opencode only: the `mcp` and `tools` config objects (null for Claude and Codex). */
  opencode: OpencodeMcpConfig | null;
}

const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SECRET_REF = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
/** `{{secret:NAME}}` → `${NAME}` (the secret is in the session env under its name). */
const refs = (v: string) => v.replace(SECRET_REF, (_m, name: string) => `\${${name}}`);
/** Header names: HTTP tokens (no CR/LF, no colon). */
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function renderMcpConfig(
  provider: McpFormat,
  servers: readonly McpServerSpec[],
  runEnv: Readonly<Record<string, string | undefined>>,
): RenderedMcpConfig {
  const env: Record<string, string> = {};
  const used: McpServerSpec[] = [];
  const skipped: RenderedMcpConfig['skipped'] = [];
  for (const original of servers) {
    const s: McpServerSpec = {
      ...original,
      env: Object.fromEntries(Object.entries(original.env).map(([k, v]) => [k, refs(v)])),
      headers: Object.fromEntries(Object.entries(original.headers ?? {}).map(([k, v]) => [k, refs(v)])),
    };
    const why = unusable(provider, s);
    if (why) {
      skipped.push({ name: s.name, reason: why });
      continue;
    }
    const resolved: Record<string, string> = {};
    let missing: string | undefined;
    for (const [k, v] of Object.entries(s.env)) {
      resolved[k] = v.replace(REF, (_m, name: string) => {
        const value = runEnv[name];
        if (value === undefined || value === '') missing ??= name;
        return value ?? '';
      });
    }
    // Header references stay references in the file; the variables they name go into the CLI env.
    for (const v of Object.values(s.headers ?? {})) {
      for (const m of v.matchAll(REF)) {
        const value = runEnv[m[1]!];
        if (value === undefined || value === '') missing ??= m[1];
        else resolved[m[1]!] = value;
      }
    }
    if (missing) {
      skipped.push({ name: s.name, reason: `needs ${missing} in the run env` });
      continue;
    }
    const clash = Object.entries(resolved).find(([k, v]) => k in env && env[k] !== v);
    if (clash) {
      skipped.push({ name: s.name, reason: `env ${clash[0]} conflicts with another server` });
      continue;
    }
    Object.assign(env, resolved);
    used.push(s);
  }
  const oc = provider === 'opencode' ? opencodeConfig(used) : null;
  const content = oc ? `${JSON.stringify(oc, null, 2)}\n` : provider === 'claude' ? claudeJson(used) : codexToml(used);
  return {
    format: provider === 'codex' ? 'toml' : 'json',
    content,
    env,
    servers: used.map((s) => s.name),
    skipped,
    allowed_tools:
      provider === 'claude' ? used.flatMap((s) => (s.tool_allowlist ?? []).map((t) => `mcp__${s.name}__${t}`)) : [],
    overrides: provider === 'codex' ? codexOverrides(used) : [],
    opencode: oc,
  };
}

function unusable(provider: string, s: McpServerSpec): string | undefined {
  if (provider !== 'opencode' && !s.providers.includes(provider)) return `not for ${provider}`;
  if (!/^[A-Za-z0-9_-]+$/.test(s.name)) return 'invalid server name';
  const badEnv = Object.keys(s.env).find((k) => !ENV_NAME.test(k));
  if (badEnv) return `invalid env name ${badEnv}`;
  if (s.transport === 'stdio') {
    if (!s.command) return 'stdio server without command';
    if ([s.command, ...s.args].some((a) => a.includes('${'))) return 'references are only allowed in env';
    return undefined;
  }
  if (!s.url || !/^https?:\/\//.test(s.url)) return `${s.transport} server without an http(s) url`;
  if (s.url.includes('${')) return 'references are only allowed in env and headers';
  if (provider === 'codex' && s.transport === 'sse') return 'codex supports stdio and streamable http only';
  const headers = Object.entries(s.headers ?? {});
  const badHeader = headers.find(([k, v]) => !HEADER_NAME.test(k) || /[\r\n]/.test(v));
  if (badHeader) return `invalid header ${badHeader[0]}`;
  if (provider === 'codex') {
    const mixed = headers.find(([k, v]) => v.includes('${') && !codexHeader(k, v));
    if (mixed) return `codex cannot use header ${mixed[0]} (a reference must be the whole value or "Bearer \${X}")`;
  }
  return undefined;
}

function claudeJson(servers: readonly McpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers) {
    mcpServers[s.name] =
      s.transport === 'stdio'
        ? {
            type: 'stdio',
            command: s.command,
            args: [...s.args],
            env: Object.fromEntries(Object.keys(s.env).map((k) => [k, `\${${k}}`])),
          }
        : {
            type: s.transport,
            url: s.url,
            ...(Object.keys(s.headers ?? {}).length ? { headers: { ...s.headers } } : {}),
          };
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/** `${X}` → opencode's `{env:X}`. */
const opencodeRefs = (v: string) => v.replace(REF, (_m, name: string) => `{env:${name}}`);

function opencodeConfig(servers: readonly McpServerSpec[]): OpencodeMcpConfig {
  const mcp: OpencodeMcpConfig['mcp'] = {};
  const tools: OpencodeMcpConfig['tools'] = {};
  for (const s of servers) {
    const headers = Object.entries(s.headers ?? {});
    mcp[s.name] =
      s.transport === 'stdio'
        ? {
            type: 'local',
            command: [s.command!, ...s.args],
            ...(Object.keys(s.env).length
              ? { environment: Object.fromEntries(Object.keys(s.env).map((k) => [k, `{env:${k}}`])) }
              : {}),
            enabled: true,
          }
        : {
            type: 'remote',
            url: s.url,
            ...(headers.length ? { headers: Object.fromEntries(headers.map(([k, v]) => [k, opencodeRefs(v)])) } : {}),
            enabled: true,
          };
    if (s.tool_allowlist?.length) {
      tools[`${s.name}_*`] = false;
      for (const t of s.tool_allowlist) tools[`${s.name}_${t}`] = true;
    }
  }
  return { mcp, tools };
}

/** TOML basic strings accept JSON's escapes (`\"`, `\\`, `\n`, `\uXXXX`). */
const tomlStr = (s: string) => JSON.stringify(s);

/** The `[mcp_servers.<name>]` keys of a server (`key`, TOML value). */
function codexEntries(s: McpServerSpec): [string, string][] {
  const out: [string, string][] = [];
  if (s.transport === 'stdio') {
    out.push(['command', tomlStr(s.command!)], ['args', `[${s.args.map(tomlStr).join(', ')}]`]);
    const names = Object.keys(s.env);
    if (names.length > 0) out.push(['env_vars', `[${names.map(tomlStr).join(', ')}]`]);
  } else {
    out.push(['url', tomlStr(s.url!)]);
    const literal: string[] = [];
    const fromEnv: string[] = [];
    for (const [k, v] of Object.entries(s.headers ?? {})) {
      const ref = codexHeader(k, v);
      if (ref?.bearer) out.push(['bearer_token_env_var', tomlStr(ref.bearer)]);
      else if (ref?.env) fromEnv.push(`${tomlStr(k)} = ${tomlStr(ref.env)}`);
      else literal.push(`${tomlStr(k)} = ${tomlStr(v)}`);
    }
    if (literal.length) out.push(['http_headers', `{ ${literal.join(', ')} }`]);
    if (fromEnv.length) out.push(['env_http_headers', `{ ${fromEnv.join(', ')} }`]);
  }
  if (s.tool_allowlist?.length) out.push(['enabled_tools', `[${s.tool_allowlist.map(tomlStr).join(', ')}]`]);
  return out;
}

function codexToml(servers: readonly McpServerSpec[]): string {
  const out = ['# VibeMachine: MCP servers of this run (generated; secrets come from the env, see env_vars).'];
  for (const s of servers) {
    out.push('', `[mcp_servers.${s.name}]`, ...codexEntries(s).map(([k, v]) => `${k} = ${v}`));
  }
  return `${out.join('\n')}\n`;
}

/**
 * Codex `-c` overrides of the servers (task 292): `mcp_servers.<name>={…}` (an inline table, parsed as TOML by the
 * CLI). They work for `codex exec resume` as well and leave the account's `CODEX_HOME` (its `auth.json` and own
 * `config.toml`) untouched.
 */
function codexOverrides(servers: readonly McpServerSpec[]): string[] {
  return servers.map(
    (s) =>
      `mcp_servers.${s.name}={ ${codexEntries(s)
        .map(([k, v]) => `${k} = ${v}`)
        .join(', ')} }`,
  );
}

/** How Codex can take a header value with a reference: as the bearer token variable or a whole-value variable. */
function codexHeader(name: string, value: string): { bearer?: string; env?: string } | undefined {
  const bearer = /^Bearer \$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  if (bearer && name.toLowerCase() === 'authorization') return { bearer: bearer[1]! };
  const whole = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
  return whole ? { env: whole[1]! } : undefined;
}
