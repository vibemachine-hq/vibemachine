// MCP commands (SPEC §13, API.md "MCP"; tasks 40, 136): catalog, what a project's runs get, owner-defined servers and
// import, checks on nodes (task 137).
import type { McpCheck, McpImportResult, McpServer, McpServerPatch, ProjectMcp } from '@vibem/shared';
import { UsageError, type Command, type OptionSpec } from '../command.js';
import type { Context } from '../context.js';
import { detail, line, oneLine } from '../output.js';

const MODES = ['dev', 'test', 'merge'];
/** Modes with an `mcp.<mode>` list (task 350). */
const SESSION_MODES = [...MODES, 'controller', 'chat'];

function mcpLine(m: McpServer): string {
  return line(
    m.name,
    m.transport,
    m.transport === 'stdio' ? [m.command, ...m.args].join(' ') : (m.url ?? ''),
    m.providers.length === 2 ? '' : `${m.providers.join('+')} only`,
    m.builtin ? 'built-in' : '',
    m.scope === 'project' ? 'project-only' : '',
    m.enabled ? '' : 'disabled',
  );
}

/** Options shared by `mcp add` and `mcp set`. */
const SERVER_OPTIONS: Record<string, OptionSpec> = {
  transport: { type: 'string', value: '<t>', description: 'stdio|http|sse (default: http with --url, else stdio)' },
  command: { type: 'string', value: '<cmd>', description: 'stdio: the server command' },
  arg: {
    type: 'string',
    multiple: true,
    dashValue: true,
    value: '<arg>',
    description: 'stdio: an argument (repeatable, in order; may start with -, e.g. --arg -y)',
  },
  url: { type: 'string', value: '<url>', description: 'http/sse: the server URL' },
  env: {
    type: 'string',
    multiple: true,
    value: '<K=V>',
    description:
      'env of the server; secrets as {{secret:NAME}} (vault) or {{secret:<integration>:<mount>/<path>#<key>}}, run env as ${VAR} (repeatable)',
  },
  header: {
    type: 'string',
    multiple: true,
    value: '<K=V>',
    description: 'http/sse header, same value rules (repeatable)',
  },
  install: {
    type: 'string',
    value: '<kind:pkg@ver>',
    description: 'npx|uvx|pip|docker|binary:<package>@<version>, or preinstalled',
  },
  provider: { type: 'string', multiple: true, value: '<p>', description: 'claude|codex only (default both)' },
  modes: {
    type: 'string',
    value: '<m,m>',
    description: 'suggested modes (dev,test,merge); a hint only — runs use the config mcp.<mode>',
  },
  'allow-tool': {
    type: 'string',
    multiple: true,
    value: '<tool>',
    description: 'expose only these tools (repeatable)',
  },
  description: { type: 'string', value: '<text>', description: 'what it is for' },
  notes: { type: 'string', value: '<text>', description: 'owner notes' },
  'memory-mb': { type: 'string', value: '<n>', description: 'memory cap of the server process' },
};

function pairs(ctx: Context, flag: string): Record<string, string> | undefined {
  const raw = ctx.strs(flag);
  if (raw.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const r of raw) {
    const eq = r.indexOf('=');
    if (eq <= 0) throw new UsageError(`--${flag}: expected K=V, got ${r}`, ctx.command);
    out[r.slice(0, eq)] = r.slice(eq + 1);
  }
  return out;
}

/** The server fields set on the command line (only those given). */
function serverFields(ctx: Context): McpServerPatch {
  const body: Record<string, unknown> = {};
  const transport = ctx.str('transport');
  if (transport !== undefined) {
    if (!['stdio', 'http', 'sse'].includes(transport))
      throw new UsageError('--transport: stdio, http or sse', ctx.command);
    body.transport = transport;
  }
  for (const [flag, field] of [
    ['command', 'command'],
    ['url', 'url'],
    ['description', 'description'],
    ['notes', 'notes'],
  ] as const) {
    const v = ctx.str(flag);
    if (v !== undefined) body[field] = v;
  }
  if (ctx.strs('arg').length) body.args = ctx.strs('arg');
  const env = pairs(ctx, 'env');
  if (env) body.env = env;
  const headers = pairs(ctx, 'header');
  if (headers) body.headers = headers;
  if (ctx.strs('allow-tool').length) body.tool_allowlist = ctx.strs('allow-tool');
  if (ctx.strs('provider').length) body.providers = ctx.strs('provider');
  const modes = ctx.str('modes');
  if (modes !== undefined)
    body.default_modes = modes
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean);
  const install = ctx.str('install');
  if (install !== undefined) {
    if (install === 'preinstalled') body.install = { kind: 'preinstalled' };
    else {
      const m = /^(npx|uvx|pip|docker|binary):(.+?)(?:@([^@/]+))?$/.exec(install);
      if (!m)
        throw new UsageError('--install: <kind>:<package>@<version>, e.g. npx:@sentry/mcp-server@0.20.0', ctx.command);
      body.install = { kind: m[1], package: m[2], ...(m[3] ? { version: m[3] } : {}) };
    }
  }
  if (ctx.str('memory-mb') !== undefined) body.resources = { memory_mb: ctx.int('memory-mb', { min: 16 }) };
  return body as McpServerPatch;
}

const importLines = (r: McpImportResult): string[] => [
  ...r.servers.map(
    (s) => `${r.dry_run ? 'would add' : r.created.includes(s.name) ? 'added' : 'kept'}  ${s.name}  ${s.transport}`,
  ),
  ...r.secrets.map(
    (x) => `secret  ${x.server}  ${x.field} -> ${x.secret}${r.dry_run ? ' (not stored yet)' : ' (stored)'}`,
  ),
  ...r.skipped.map((x) => `skipped  ${x.name}  ${x.reason}`),
  ...(r.dry_run && r.servers.length ? ['dry run: nothing stored; repeat with --apply to import'] : []),
];

export const mcpCommands: Command[] = [
  {
    path: ['mcp', 'ls'],
    summary: 'list the MCP catalog; with --mode, the servers runs of the project get in that mode',
    list: true,
    options: {
      project: { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT) for --mode' },
      mode: {
        type: 'string',
        value: '<mode>',
        description: 'dev|test|merge|controller|chat: servers enabled for this mode',
      },
      provider: { type: 'string', value: '<provider>', description: 'claude|codex: only servers rendered for it' },
      node: {
        type: 'string',
        value: '<node>',
        description: 'with --mode: leave out servers failing their check there',
      },
    },
    async run(ctx) {
      const mode = ctx.str('mode');
      const node = ctx.str('node');
      if (mode === undefined) {
        if (ctx.str('provider')) throw new UsageError('--provider needs --mode', ctx.command);
        await ctx.list((query) => ctx.call('listMcp', { query: query as never }), mcpLine);
        return;
      }
      if (!SESSION_MODES.includes(mode))
        throw new UsageError('--mode must be dev, test, merge, controller or chat', ctx.command);
      const provider = ctx.str('provider');
      if (provider !== undefined && provider !== 'claude' && provider !== 'codex') {
        throw new UsageError('--provider must be claude or codex', ctx.command);
      }
      const res: ProjectMcp = await ctx.call('getProjectMcp', {
        params: { id: ctx.project() },
        query: {
          mode: mode as 'dev',
          ...(provider ? { provider: provider as 'claude' } : {}),
          ...(node ? { node } : {}),
        },
      });
      ctx.print(res, () => [
        ...res.servers.map(mcpLine),
        ...(res.servers.length === 0 ? [`(no MCP servers for ${mode})`] : []),
        ...res.failing.map((n) => `${n}  (left out: its latest check failed)`),
        ...(res.servers.length
          ? [
              `context: ~${res.schema_tokens} tokens of tool schemas per session` +
                (res.unchecked.length ? ` (not checked yet: ${res.unchecked.join(', ')})` : ''),
            ]
          : []),
        ...res.missing.map((n) => `${n}  (enabled in config but not in the catalog)`),
        ...res.not_for_provider.map((n) => `${n}  (not for ${provider})`),
        ...res.disabled.map((n) => `${n}  (disabled, or project-only for another project)`),
        ...(res.repo_host ? [res.repo_host] : []),
      ]);
    },
  },
  {
    path: ['mcp', 'show'],
    summary: 'show an MCP catalog entry',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const m = await ctx.call('getMcp', { params: { name: ctx.arg('name') as string } });
      ctx.renamedHint('MCP server', ctx.arg('name') as string, m.name);
      const checks = ctx.json
        ? undefined
        : await ctx.call('getMcpChecks', { params: { name: m.name } }).catch(() => undefined);
      ctx.print(m, () => [
        ...detail([
          ['mcp', m.name],
          ['description', m.description],
          ['transport', m.transport],
          ['command', m.command ? [m.command, ...m.args].join(' ') : undefined],
          ['url', m.url ?? undefined],
          ['env', Object.entries(m.env).map(([k, v]) => `${k}=${v}`)],
          ['providers', m.providers.join(', ')],
          ['default modes', m.default_modes.join(', ') || '-'],
          ['headers', Object.entries(m.headers).map(([k, v]) => `${k}: ${v}`)],
          [
            'install',
            m.install ? [m.install.kind, m.install.package, m.install.version].filter(Boolean).join(' ') : undefined,
          ],
          ['tools', m.tool_allowlist.length ? m.tool_allowlist.join(', ') : 'all'],
          ['memory', m.resources.memory_mb !== undefined ? `${m.resources.memory_mb} MB` : undefined],
          ['scope', m.scope === 'project' ? `project ${m.project_id}` : 'global'],
          ['enabled', m.enabled ? 'yes' : 'no'],
          ['built-in', m.builtin ? 'yes' : 'no'],
          ['version', m.version],
          ['notes', m.notes || undefined],
        ]),
        ...(checks?.checks ?? []).map((c) => `check ${checkLine(c)}`),
      ]);
    },
  },
  {
    path: ['mcp', 'check'],
    summary: 'check an MCP server on nodes: start it, list its tools and their context cost (stored per node)',
    args: [{ name: 'name', required: true }],
    options: {
      node: { type: 'string', value: '<node>', description: 'only this node (default: every connected node)' },
    },
    async run(ctx) {
      const node = ctx.str('node');
      const res = await ctx.call('checkMcp', {
        params: { name: ctx.arg('name') as string },
        body: node ? { node } : {},
      });
      ctx.print(res, () => [
        ...res.checks.map(checkLine),
        // The check starts the built-in server without a session token, so it lists every tool (task 363).
        ...(ctx.arg('name') === 'vibem'
          ? [
              'note: vibem is checked without a session token (owner view, no per-mode allowlist); sessions get vibem_mcp.tools.<mode> — see `vibem mcp ls --mode controller`',
            ]
          : []),
      ]);
      // Exit 1 when a check of this call failed (scripts and agents can rely on it); not checkable is no failure.
      if (
        res.checks.some((c) => !c.ok && c.checkable !== false && (!node || c.node_name === node || c.node_id === node))
      )
        return 1;
    },
  },
  {
    path: ['mcp', 'install'],
    summary: "install an MCP server's pinned version on nodes (npx/uvx/pip into the node data dir), then check it",
    args: [{ name: 'name', required: true }],
    options: {
      node: { type: 'string', value: '<node>', description: 'only this node (default: every connected node)' },
    },
    async run(ctx) {
      const node = ctx.str('node');
      const res = await ctx.call('installMcp', {
        params: { name: ctx.arg('name') as string },
        body: node ? { node } : {},
      });
      ctx.print(res, () => [`queued ${res.job.kind} job ${res.job_id} (vibem job show ${res.job_id})`]);
    },
  },
  {
    path: ['mcp', 'add'],
    summary: 'add an MCP server (global, or project-only with --project)',
    args: [{ name: 'name', required: true }],
    options: {
      ...SERVER_OPTIONS,
      project: { type: 'string', value: '<slug>', description: 'only this project may enable it' },
      disabled: { type: 'boolean', description: 'add it disabled' },
    },
    async run(ctx) {
      const fields = serverFields(ctx);
      const transport = fields.transport ?? (fields.url ? 'http' : 'stdio');
      const created = await ctx.call('createMcp', {
        body: {
          ...fields,
          name: ctx.arg('name') as string,
          transport,
          ...(ctx.str('project') ? { project: ctx.str('project') } : {}),
          ...(ctx.flag('disabled') ? { enabled: false } : {}),
        },
      });
      ctx.print(created, () => [
        `added ${created.name} (${created.transport}${created.scope === 'project' ? ', project-only' : ''})`,
      ]);
    },
  },
  {
    path: ['mcp', 'set'],
    summary: 'change an MCP server (built-ins: only enable/disable, modes, tools, env, notes)',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      ...SERVER_OPTIONS,
      name: {
        type: 'string',
        value: '<new>',
        description: 'rename it (owner-defined only; config mcp lists follow, the old name keeps resolving)',
      },
      enable: { type: 'boolean', description: 'enable it' },
      disable: { type: 'boolean', description: 'disable it (never rendered into runs)' },
    },
    async run(ctx) {
      const body: McpServerPatch = serverFields(ctx);
      if (ctx.flag('enable') && ctx.flag('disable'))
        throw new UsageError('--enable or --disable, not both', ctx.command);
      if (ctx.flag('enable')) body.enabled = true;
      if (ctx.flag('disable')) body.enabled = false;
      const rename = ctx.str('name');
      if (rename !== undefined) body.name = rename;
      if (Object.keys(body).length === 0) throw new UsageError('nothing to change', ctx.command);
      const ref = ctx.arg('name') as string;
      const m = await ctx.call('patchMcp', { params: { name: ref }, body });
      if (rename === undefined) ctx.renamedHint('MCP server', ref, m.name);
      ctx.print(m, () => [
        `${rename !== undefined && rename !== ref ? `renamed ${ref} → ${m.name}; ` : ''}${m.name}: version ${m.version}${
          m.enabled ? '' : ' (disabled)'
        }`,
      ]);
    },
  },
  {
    path: ['mcp', 'rm'],
    summary: 'remove an owner-defined MCP server (built-ins: use mcp set --disable)',
    args: [{ name: 'name', required: true }],
    write: true,
    async run(ctx) {
      const res = await ctx.call('deleteMcp', { params: { name: ctx.arg('name') as string } });
      ctx.print(res, () => [`removed ${ctx.arg('name') as string}`]);
    },
  },
  {
    path: ['mcp', 'import'],
    summary: 'import servers from a Claude .mcp.json or Codex config.toml (- for stdin); a preview unless --apply',
    args: [{ name: 'file', required: true }],
    options: {
      format: { type: 'string', value: '<f>', description: 'claude|codex (default: detected)' },
      project: { type: 'string', value: '<slug>', description: 'import as project-only servers' },
      apply: { type: 'boolean', description: 'store the servers and move detected secrets to the vault' },
      replace: { type: 'boolean', description: 'overwrite existing servers of the same name' },
    },
    async run(ctx) {
      const file = ctx.arg('file') as string;
      const text = file === '-' ? await ctx.io.readStdin() : await ctx.io.readFile(file);
      const format = ctx.str('format');
      if (format !== undefined && format !== 'claude' && format !== 'codex') {
        throw new UsageError('--format: claude or codex', ctx.command);
      }
      const res = await ctx.call('importMcp', {
        body: {
          text,
          dry_run: !ctx.flag('apply'),
          ...(format ? { format: format as 'claude' } : {}),
          ...(ctx.str('project') ? { project: ctx.str('project') } : {}),
          ...(ctx.flag('replace') ? { replace: true } : {}),
        },
      });
      ctx.print(res, () => importLines(res));
    },
  },
];

/** `pi  ok  12 tools  ~3400 tokens  2026-…` / `pi  FAILED  error  2026-…` / `pi  NOT CHECKABLE  why  2026-…`. */
function checkLine(c: McpCheck): string {
  return line(
    c.node_name,
    c.ok ? 'ok' : c.checkable === false ? 'NOT CHECKABLE' : 'FAILED',
    c.ok
      ? `${c.tools.length} tool${c.tools.length === 1 ? '' : 's'}  ~${c.schema_tokens} tokens`
      : oneLine(c.error ?? 'failed', c.checkable === false ? 300 : 160),
    c.skipped_env.length ? `skipped ${c.skipped_env.join(', ')}` : '',
    c.checked_at,
  );
}
