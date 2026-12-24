// Browser session commands (SPEC §14.1, API.md "Browser sessions"; task 165). Owner only.
import type { BrowserSession } from '@vibem/shared';
import type { Command } from '../command.js';
import { line } from '../output.js';
import { loadProjectSlugs } from './slugs.js';

const sessionLine = (b: BrowserSession, url: string, project?: string) =>
  line(
    b.id,
    project ?? b.project_id,
    b.node_name,
    b.browser ?? '',
    `${b.memory_mb} MB`,
    `idle ${b.idle_minutes} min`,
    b.persistent ? 'persistent profile' : '',
    `${url}${b.cdp_path}`,
  );

export const browserCommands: Command[] = [
  {
    path: ['browser', 'ls'],
    summary: 'list built-in browser sessions on the connected nodes',
    list: true,
    async run(ctx) {
      // The project slug tells sessions of several projects apart (task 363).
      const slugs = await loadProjectSlugs(ctx, true);
      await ctx.list(
        (query) => ctx.call('listBrowsers', { query: query as never }),
        (b: BrowserSession) => sessionLine(b, ctx.settings.api.replace(/\/+$/, ''), slugs.get(b.project_id)),
      );
    },
  },
  {
    path: ['browser', 'open'],
    summary: 'start a headless Chromium session of the project on a node; prints its CDP endpoint (owner token)',
    write: 'unversioned',
    options: {
      project: { type: 'string', value: '<slug>', description: 'project (default $VIBEM_PROJECT)' },
      node: { type: 'string', value: '<node>', description: 'node name or id (default: the first able node)' },
      persistent: { type: 'boolean', description: "keep cookies and logins in the project's profile on the node" },
      'memory-mb': { type: 'string', value: '<n>', description: 'memory cap (default 1024)' },
      'idle-minutes': { type: 'string', value: '<n>', description: 'close after n idle minutes (default 30)' },
    },
    async run(ctx) {
      const node = ctx.str('node');
      const b = await ctx.call('openBrowser', {
        params: { id: ctx.project() },
        body: {
          ...(node ? { node } : {}),
          ...(ctx.flag('persistent') ? { persistent: true } : {}),
          ...(ctx.str('memory-mb') !== undefined ? { memory_mb: ctx.int('memory-mb', { min: 256, max: 16_384 }) } : {}),
          ...(ctx.str('idle-minutes') !== undefined
            ? { idle_minutes: ctx.int('idle-minutes', { min: 1, max: 1440 }) }
            : {}),
        },
      });
      ctx.print(b, () => [
        `${b.id}  on ${b.node_name}  ${b.browser ?? ''}`,
        `CDP: ${ctx.settings.api.replace(/\/+$/, '')}${b.cdp_path}  (Authorization: Bearer <owner token>)`,
      ]);
    },
  },
  {
    path: ['browser', 'close'],
    summary: 'close a browser session',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const res = await ctx.call('closeBrowser', { params: { id: ctx.arg('id') as string } });
      ctx.print(res, () => [`closed ${ctx.arg('id') as string}`]);
    },
  },
];
