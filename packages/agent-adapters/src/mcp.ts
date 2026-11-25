/**
 * MCP config rendering (SPEC §13, task 40): the servers enabled for a run become Claude Code's `.mcp.json`
 * (`--mcp-config <file>`) or the `[mcp_servers.*]` of Codex's `config.toml` (`<CODEX_HOME>/config.toml`).
 *
 * No secret is ever written into these files. A server's `env` values are literals or `${VAR}` references to the run
 * env; they are resolved into `env` of the result (added to the provider CLI's process env) and the file only names
 * them: Claude expands `"K": "${K}"` itself, Codex forwards `env_vars = ["K"]`. A server whose references cannot be
 * resolved (e.g. gitea without a git token), that is not meant for the provider, or whose transport the provider
 * cannot use is skipped with a reason.
 */
export interface McpServerSpec {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string | null;
  args: readonly string[];
  url?: string | null;
  env: Readonly<Record<string, string>>;
  providers: readonly string[];
}

export interface RenderedMcpConfig {
  format: 'json' | 'toml';
  content: string;
  /** Env the provider CLI needs for the rendered servers (resolved values; never logged). */
  env: Record<string, string>;
  servers: string[];
  skipped: { name: string; reason: string }[];
}

const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function renderMcpConfig(
  provider: 'claude' | 'codex',
  servers: readonly McpServerSpec[],
  runEnv: Readonly<Record<string, string | undefined>>,
): RenderedMcpConfig {
  const env: Record<string, string> = {};
  const used: McpServerSpec[] = [];
  const skipped: RenderedMcpConfig['skipped'] = [];
  for (const s of servers) {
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
  const content = provider === 'claude' ? claudeJson(used) : codexToml(used);
  return {
    format: provider === 'claude' ? 'json' : 'toml',
    content,
    env,
    servers: used.map((s) => s.name),
    skipped,
  };
}

function unusable(provider: string, s: McpServerSpec): string | undefined {
  if (!s.providers.includes(provider)) return `not for ${provider}`;
  if (!/^[A-Za-z0-9_-]+$/.test(s.name)) return 'invalid server name';
  const badEnv = Object.keys(s.env).find((k) => !ENV_NAME.test(k));
  if (badEnv) return `invalid env name ${badEnv}`;
  if (s.transport === 'stdio') {
    if (!s.command) return 'stdio server without command';
    if ([s.command, ...s.args].some((a) => a.includes('${'))) return 'references are only allowed in env';
    return undefined;
  }
  if (!s.url || !/^https?:\/\//.test(s.url)) return `${s.transport} server without an http(s) url`;
  if (s.url.includes('${')) return 'references are only allowed in env';
  if (provider === 'codex' && s.transport === 'sse') return 'codex supports stdio and streamable http only';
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
        : { type: s.transport, url: s.url };
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/** TOML basic strings accept JSON's escapes (`\"`, `\\`, `\n`, `\uXXXX`). */
const tomlStr = (s: string) => JSON.stringify(s);

function codexToml(servers: readonly McpServerSpec[]): string {
  const out = ['# VibeMachine: MCP servers of this run (generated; secrets come from the env, see env_vars).'];
  for (const s of servers) {
    out.push('', `[mcp_servers.${s.name}]`);
    if (s.transport === 'stdio') {
      out.push(`command = ${tomlStr(s.command!)}`, `args = [${s.args.map(tomlStr).join(', ')}]`);
      const names = Object.keys(s.env);
      if (names.length > 0) out.push(`env_vars = [${names.map(tomlStr).join(', ')}]`);
    } else {
      out.push(`url = ${tomlStr(s.url!)}`);
    }
  }
  return `${out.join('\n')}\n`;
}
