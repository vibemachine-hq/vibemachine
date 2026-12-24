// Terminal commands (SPEC §14.1, API.md "Terminals"; task 480). Owner only. Attaching needs a WebSocket client
// (the web UI's Terminal tabs, task 483); the CLI lists, opens and closes.
import type { Terminal } from '@vibem/shared';
import type { Command } from '../command.js';
import { line } from '../output.js';

const terminalLine = (t: Terminal) =>
  line(
    t.id,
    t.kind,
    t.branch ?? t.container,
    t.node_name,
    `${t.cols}x${t.rows}`,
    t.clients === 1 ? '1 client' : `${t.clients} clients`,
    t.writable ? 'writable' : 'read-only (take the run over to type)',
  );

export const terminalCommands: Command[] = [
  {
    path: ['terminal', 'ls'],
    summary: 'list terminals (PTY sessions) on the connected nodes',
    list: true,
    async run(ctx) {
      await ctx.list((query) => ctx.call('listTerminals', { query: query as never }), terminalLine);
    },
  },
  {
    path: ['terminal', 'open'],
    summary:
      "open a terminal: a fresh checkout of the project on its own branch (default), a run (--run), a managed container (--container --node) or the node's own shell (--node)",
    write: 'unversioned',
    options: {
      project: {
        type: 'string',
        value: '<slug>',
        description: 'project of a workspace terminal (default $VIBEM_PROJECT)',
      },
      run: { type: 'string', value: '<run>', description: 'run id: a shell in its container (typing needs takeover)' },
      container: { type: 'string', value: '<name>', description: 'container name or id on --node' },
      node: { type: 'string', value: '<node>', description: 'node name or id (with --container)' },
      user: { type: 'string', value: '<user>', description: "container user (default: the container's own)" },
      'memory-mb': { type: 'string', value: '<n>', description: 'memory cap of a workspace terminal (default 1024)' },
      account: {
        type: 'string',
        value: '<account>',
        description: 'provider account for a workspace terminal (locked while it is open; claude/codex work by hand)',
      },
      'idle-minutes': {
        type: 'string',
        value: '<n>',
        description: 'close after n minutes without a client (default 60)',
      },
    },
    async run(ctx) {
      const run = ctx.str('run');
      const container = ctx.str('container');
      const node = ctx.str('node');
      const user = ctx.str('user');
      if (run && container) throw new Error('give either --run or --container (with --node), not both');
      // --node alone: the node's own shell (audited; the node may disable it).
      const kind = run ? 'run' : container ? 'container' : node ? 'node' : 'workspace';
      const t = await ctx.call('openTerminal', {
        body: {
          kind,
          ...(kind === 'workspace' ? { project: ctx.project() } : {}),
          ...(ctx.str('account') !== undefined ? { account: ctx.str('account') } : {}),
          ...(ctx.str('memory-mb') !== undefined ? { memory_mb: ctx.int('memory-mb', { min: 128, max: 16_384 }) } : {}),
          ...(run ? { run } : {}),
          ...(container ? { container } : {}),
          ...(node ? { node } : {}),
          ...(user ? { user } : {}),
          ...(ctx.str('idle-minutes') !== undefined
            ? { idle_minutes: ctx.int('idle-minutes', { min: 1, max: 1440 }) }
            : {}),
        } as never,
      });
      ctx.print(t, () => [
        terminalLine(t),
        `attach: ${ctx.settings.api.replace(/\/+$/, '')}${t.attach_path} (WebSocket)`,
      ]);
    },
  },
  {
    path: ['terminal', 'close'],
    summary: 'close a terminal (ends its shell)',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('closeTerminal', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`closed ${ctx.arg('id') as string}`]);
    },
  },
];
