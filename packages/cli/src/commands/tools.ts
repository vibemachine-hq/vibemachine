// Tool commands (task 211, SPEC §17.30): provider CLIs in a node's data dir — list, update (install + smoke test +
// switch), rollback. Sessions keep the version they started with.
import type { NodeToolChange } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';

const changeLine = (c: NodeToolChange) =>
  c.action === 'unchanged'
    ? `${c.node_name}: ${c.name} stays at ${c.current ?? 'none'}`
    : `${c.node_name}: ${c.name} ${c.previous ?? 'none'} → ${c.current ?? 'none'} (${c.action})` +
      (c.removed.length ? `; removed ${c.removed.join(', ')}` : '') +
      conformanceText(c);

/** The format-drift check of the new version (task 217): drift lines follow, other outcomes in a few words. */
function conformanceText(c: NodeToolChange): string {
  const k = c.conformance;
  if (!k) return '';
  if (k.status === 'drift') {
    const issues = k.drift ?? [];
    return `; FORMAT DRIFT vs the mock (${issues.length} issue${issues.length === 1 ? '' : 's'}, inbox item opened)${issues.map((d) => `\n  ${d}`).join('')}`;
  }
  if (k.status === 'ok') return '; conformance ok';
  return `; conformance ${k.status}${k.reason ? ` (${k.reason})` : ''}`;
}

const VERSION_OPTION = {
  version: { type: 'string', value: '<x.y.z>', description: 'exact version' },
} as const;

function nodeOf(node: string | undefined): string {
  if (!node) throw new UsageError('--node <node> is required');
  return node;
}

export const toolCommands: Command[] = [
  {
    path: ['tool', 'catalog'],
    summary: 'the tool catalog by category (source, size, preinstall) and the preinstall list (tools.preinstall)',
    options: { search: { type: 'string', value: '<text>', description: 'only entries whose name/description match' } },
    async run(ctx) {
      const res = await ctx.call('getToolCatalog', {});
      const q = ctx.str('search')?.toLowerCase();
      const shown = res.tools.filter(
        (t) => !q || t.name.includes(q) || t.description.toLowerCase().includes(q) || t.package.includes(q),
      );
      ctx.print({ ...res, tools: shown }, () => {
        const out: string[] = [];
        for (const category of [...new Set(shown.map((t) => t.category))]) {
          out.push(`${category}:`);
          for (const t of shown.filter((x) => x.category === category)) {
            out.push(
              `  ${line(
                t.name + (t.recommended ? ' ★' : ''),
                t.preinstall ? 'preinstall' : 'on demand',
                `${t.source}:${t.package}`,
                t.size_mb ? `~${t.size_mb} MB` : '-',
                t.description + (t.login ? ' (needs a login)' : '') + (t.custom ? ' (custom)' : ''),
              )}`,
            );
          }
        }
        out.push(`preinstall: ${res.preinstall.join(', ') || '(none)'}`);
        for (const [node, tools] of Object.entries(res.exclude)) out.push(`excluded on ${node}: ${tools.join(', ')}`);
        return out;
      });
    },
  },
  {
    path: ['tool', 'catalog', 'add'],
    summary: 'add a custom catalog entry: a nixpkgs package under a catalog name (selectable for tools.preinstall)',
    args: [{ name: 'name', required: true }],
    options: {
      nix: { type: 'string', value: '<attr>', description: 'nixpkgs attribute (e.g. ripgrep, python3Packages.black)' },
      description: { type: 'string', value: '<text>', description: 'one line shown in the catalog' },
      category: { type: 'string', value: '<word>', description: 'catalog group (default custom)' },
      smoke: { type: 'string', value: '<cmd>', description: 'command that must exit 0 once installed' },
    },
    async run(ctx) {
      const attr = ctx.str('nix');
      const description = ctx.str('description');
      if (!attr || !description) throw new UsageError('--nix <attr> and --description <text> are required');
      const category = ctx.str('category');
      const smoke = ctx.str('smoke');
      const res = await ctx.call('addCatalogEntry', {
        body: {
          name: ctx.arg('name') as string,
          attr,
          description,
          ...(category ? { category } : {}),
          ...(smoke ? { smoke } : {}),
        },
      });
      ctx.print(res, () => [
        `added ${ctx.arg('name')} (nixpkgs ${attr}); vibem config set --global tools.preinstall … to preinstall it`,
      ]);
    },
  },
  {
    path: ['tool', 'catalog', 'rm'],
    summary: 'remove a custom catalog entry (and from tools.preinstall)',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const res = await ctx.call('removeCatalogEntry', { params: { name: ctx.arg('name') as string } });
      ctx.print(res, () => [`removed ${ctx.arg('name')}`]);
    },
  },
  {
    path: ['tool', 'ls'],
    summary: 'tools in a node data dir (claude, codex): current version and installed ones',
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' } },
    async run(ctx) {
      const res = await ctx.call('getNodeTools', { params: { id: nodeOf(ctx.str('node')) } });
      // A header names the columns; no other versions is said in words, not an unlabeled '-' (task 275).
      ctx.print(res, () => [
        line('TOOL', 'CURRENT', 'OTHER VERSIONS'),
        ...res.tools.map((t) =>
          line(
            t.name,
            t.current ?? '(not installed)',
            t.versions.filter((v) => v !== t.current).join(', ') || '(none)',
          ),
        ),
      ]);
    },
  },
  {
    path: ['tool', 'check'],
    summary: 'check a node for tool updates now (acts on tools.policy: auto installs, notify asks in the inbox)',
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' } },
    async run(ctx) {
      const res = await ctx.call('checkNodeTools', { params: { id: nodeOf(ctx.str('node')) } });
      ctx.print(res, () => [`queued ${res.job.kind} job ${res.job_id} (vibem job show ${res.job_id})`]);
    },
  },
  {
    path: ['tool', 'update'],
    summary: 'install a tool version on a node (default: latest), smoke-test it and make it current',
    args: [{ name: 'tool', required: true }],
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' }, ...VERSION_OPTION },
    async run(ctx) {
      const version = ctx.str('version');
      const res = await ctx.call('updateNodeTool', {
        params: { id: nodeOf(ctx.str('node')), name: ctx.arg('tool') as string },
        body: version ? { version } : {},
      });
      ctx.print(res, () => [changeLine(res), ...(res.smoke ? [`smoke: ${res.smoke}`] : [])]);
    },
  },
  {
    path: ['tool', 'rollback'],
    summary: 'make an installed older tool version current again (default: the newest older one)',
    args: [{ name: 'tool', required: true }],
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' }, ...VERSION_OPTION },
    async run(ctx) {
      const version = ctx.str('version');
      const res = await ctx.call('rollbackNodeTool', {
        params: { id: nodeOf(ctx.str('node')), name: ctx.arg('tool') as string },
        body: version ? { version } : {},
      });
      ctx.print(res, () => [changeLine(res)]);
    },
  },
];
