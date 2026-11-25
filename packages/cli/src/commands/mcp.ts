// MCP commands (SPEC §13, API.md "MCP"; task 40): catalog and what a project's runs get. Add/import/check: 136/137.
import type { McpServer, ProjectMcp } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { detail, line } from '../output.js';

const MODES = ['dev', 'test', 'merge'];

function mcpLine(m: McpServer): string {
  return line(
    m.name,
    m.transport,
    m.transport === 'stdio' ? [m.command, ...m.args].join(' ') : (m.url ?? ''),
    m.providers.length === 2 ? '' : `${m.providers.join('+')} only`,
    m.builtin ? 'built-in' : '',
  );
}

export const mcpCommands: Command[] = [
  {
    path: ['mcp', 'ls'],
    summary: 'list the MCP catalog; with --mode, the servers runs of the project get in that mode',
    list: true,
    options: {
      project: { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT) for --mode' },
      mode: { type: 'string', value: '<mode>', description: 'dev|test|merge: servers enabled for this mode' },
      provider: { type: 'string', value: '<provider>', description: 'claude|codex: only servers rendered for it' },
    },
    async run(ctx) {
      const mode = ctx.str('mode');
      if (mode === undefined) {
        if (ctx.str('provider')) throw new UsageError('--provider needs --mode', ctx.command);
        await ctx.list((query) => ctx.call('listMcp', { query: query as never }), mcpLine);
        return;
      }
      if (!MODES.includes(mode)) throw new UsageError('--mode must be dev, test or merge', ctx.command);
      const provider = ctx.str('provider');
      if (provider !== undefined && provider !== 'claude' && provider !== 'codex') {
        throw new UsageError('--provider must be claude or codex', ctx.command);
      }
      const res: ProjectMcp = await ctx.call('getProjectMcp', {
        params: { id: ctx.project() },
        query: { mode: mode as 'dev', ...(provider ? { provider: provider as 'claude' } : {}) },
      });
      ctx.print(res, () => [
        ...res.servers.map(mcpLine),
        ...(res.servers.length === 0 ? [`(no MCP servers for ${mode})`] : []),
        ...res.missing.map((n) => `${n}  (enabled in config but not in the catalog)`),
        ...res.not_for_provider.map((n) => `${n}  (not for ${provider})`),
      ]);
    },
  },
  {
    path: ['mcp', 'show'],
    summary: 'show an MCP catalog entry',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const m = await ctx.call('getMcp', { params: { name: ctx.arg('name') as string } });
      ctx.print(m, () =>
        detail([
          ['mcp', m.name],
          ['description', m.description],
          ['transport', m.transport],
          ['command', m.command ? [m.command, ...m.args].join(' ') : undefined],
          ['url', m.url ?? undefined],
          ['env', Object.entries(m.env).map(([k, v]) => `${k}=${v}`)],
          ['providers', m.providers.join(', ')],
          ['default modes', m.default_modes.join(', ') || '-'],
          ['built-in', m.builtin ? 'yes' : 'no'],
        ]),
      );
    },
  },
];
