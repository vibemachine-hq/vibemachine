// Tool commands (task 211, SPEC §17.30): provider CLIs in a node's data dir — list, update (install + smoke test +
// switch), rollback. Sessions keep the version they started with.
import type { NodeTool, NodeToolChange, ToolMigration } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import { line } from '../output.js';
import { requestPackages, searchNixpkgs, toolListLines } from './packages.js';

const projectOption = {
  project: {
    type: 'string',
    short: 'p',
    value: '<slug>',
    description: "a project's tool list (default: the global list every node has)",
  },
} as const;

function migrationLines(r: ToolMigration): string[] {
  if (r.layers.length === 0) return ['nothing to migrate: no packages.shared / packages.project left'];
  const out: string[] = [];
  for (const l of r.layers) {
    out.push(`${l.layer === 'global' ? 'global layer' : `project ${l.project}`}:`);
    for (const key of [...new Set([...Object.keys(l.before), ...Object.keys(l.after)])]) {
      const show = (v: unknown) =>
        v === undefined ? '(unset)' : Array.isArray(v) ? v.join(' ') || '[]' : JSON.stringify(v);
      out.push(`  ${key}: ${show(l.before[key])} → ${show(l.after[key])}`);
    }
    if (l.layer === 'project' && l.before['packages.shared'] !== undefined) {
      out.push('  (packages.shared counts on the global layer only: this copy had no effect and is dropped)');
    }
  }
  if (r.custom_added.length) out.push(`new custom catalog entries: ${r.custom_added.join(', ')}`);
  const lost = r.profiles.filter((p) => p.lost.length);
  out.push(
    lost.length
      ? `WOULD LOSE: ${lost.map((p) => `${p.lost.join(', ')} (${p.project_id ?? 'shared'}${p.node_name ? ` on ${p.node_name}` : ''})`).join('; ')}`
      : 'every node keeps every package',
  );
  out.push(r.applied ? 'applied (vibem config history shows it; undo per layer)' : 'dry run: --apply to change');
  return out;
}

/** `vibem tool ls --node`: a header names the columns; no other versions is said in words, not '-' (task 275). */
export function nodeToolLines(tools: readonly NodeTool[]): string[] {
  return [
    line('TOOL', 'CURRENT', 'OTHER VERSIONS'),
    ...tools.flatMap((t) => [
      line(t.name, t.current ?? '(not installed)', t.versions.filter((v) => v !== t.current).join(', ') || '(none)'),
      // A Mac's tool sets (VM-2172): each set's current under the tool, unless it is only in the Linux one.
      ...(t.sets?.some((s) => s.platform !== 'linux')
        ? t.sets.map((s) =>
            line(
              `  ${s.platform}`,
              s.current ?? '(none)',
              s.versions.filter((v) => v !== s.current).join(', ') || '(none)',
            ),
          )
        : []),
    ]),
  ];
}

export const changeLine = (c: NodeToolChange) =>
  c.action === 'unchanged'
    ? `${c.node_name}: ${c.name} stays at ${c.current ?? 'none'}`
    : `${c.node_name}: ${c.name} ${c.previous ?? 'none'} → ${c.current ?? 'none'} (${c.action})` +
      (c.removed.length ? `; removed ${c.removed.join(', ')}` : '') +
      conformanceText(c) +
      setsText(c);

/** Several tool sets (VM-2172: a Mac's Linux and darwin tools): what each did, a failed fresh install included. */
export function setsText(c: NodeToolChange): string {
  if (!c.sets || c.sets.length < 2) return '';
  return `\n  ${c.sets
    .map((s) =>
      s.change
        ? `${s.platform}: ${s.change.action === 'unchanged' ? `stays at ${s.change.current ?? 'none'}` : `${s.change.previous ?? 'none'} → ${s.change.current ?? 'none'}`}`
        : `${s.platform}: failed: ${s.error ?? 'unknown error'}`,
    )
    .join('\n  ')}`;
}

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
    path: ['tool', 'add'],
    summary:
      'add tools to the global list (every node) or -p a project list: catalog names, nixpkgs attributes or ' +
      'nix:<attr> (outside the catalog: a custom entry for the owner, nix:<attr> otherwise); inside a run: ' +
      'request them for the project (tools.agent_policy may ask the owner) and wait until they are on PATH',
    args: [{ name: 'tools', required: true, rest: true }],
    options: {
      ...projectOption,
      request: { type: 'boolean', description: 'request as an agent (default inside runs: VIBEM_RUN_ID is set)' },
      reason: { type: 'string', value: '<text>', description: 'why (shown to the owner when approval is needed)' },
      'no-wait': { type: 'boolean', description: 'do not wait for approval and installation' },
      timeout: { type: 'string', value: '<s>', description: 'give up waiting after s seconds (default 1800)' },
    },
    async run(ctx) {
      const tools = ctx.args.tools as string[];
      const project = ctx.str('project');
      if (ctx.flag('request') || ctx.io.env.VIBEM_RUN_ID) {
        return requestPackages(
          ctx,
          project,
          tools.map((t) => t.replace(/^nix:/, '')),
        );
      }
      const res = await ctx.call('editToolList', { body: { add: tools, ...(project ? { project } : {}) } });
      ctx.print(res, () => [...toolListLines(res), 'nodes install them (vibem pkg ls / vibem tool ls --node: state)']);
    },
  },
  {
    path: ['tool', 'rm'],
    summary: 'remove tools from the global list or -p a project list (by name, nixpkgs attribute or nix:<attr>)',
    args: [{ name: 'tools', required: true, rest: true }],
    options: projectOption,
    async run(ctx) {
      const project = ctx.str('project');
      const res = await ctx.call('editToolList', {
        body: { remove: ctx.args.tools as string[], ...(project ? { project } : {}) },
      });
      ctx.print(res, () => toolListLines(res));
    },
  },
  {
    path: ['tool', 'search'],
    summary: 'find a tool: catalog entries and nixpkgs packages (the cluster revision) matching the text',
    args: [{ name: 'query', required: true, rest: true }],
    options: { limit: { type: 'string', short: 'n', value: '<n>', description: 'nixpkgs results (default 20)' } },
    async run(ctx) {
      const q = (ctx.args.query as string[]).join(' ');
      const lower = q.toLowerCase();
      const catalog = (await ctx.call('getToolCatalog', {})).tools.filter(
        (t) =>
          t.name.includes(lower) ||
          t.package.toLowerCase().includes(lower) ||
          t.description.toLowerCase().includes(lower),
      );
      const nix = await searchNixpkgs(ctx, q, ctx.int('limit', { min: 1, max: 200 }) ?? 20);
      ctx.print({ catalog, nixpkgs: nix?.items ?? [] }, () => [
        'catalog:',
        ...(catalog.length
          ? catalog.map((t) => `  ${line(t.name, `${t.source}:${t.package}`, t.description)}`)
          : ['  (no match)']),
        'nixpkgs:',
        ...(nix?.items.length
          ? nix.items.map((p) => `  ${line(p.attr, p.version || '-', p.description)}`)
          : ['  (no match)']),
        'add one with vibem tool add <name|attr> [-p <project>]',
      ]);
      return nix ? 0 : 1;
    },
  },
  {
    path: ['tool', 'migrate'],
    summary:
      'move the old package lists (packages.shared, packages.project) into the tool lists: a dry run shows the ' +
      'diff per layer and whether any node would lose a package; --apply changes it (owner)',
    options: {
      apply: { type: 'boolean', description: 'apply the migration (refused when a node would lose a package)' },
    },
    async run(ctx) {
      const res = await ctx.call('migrateTools', { body: { dry_run: !ctx.flag('apply') } });
      ctx.print(res, () => migrationLines(res));
    },
  },
  {
    path: ['tool', 'ls'],
    summary:
      'the global tool list (or -p a project list) with --node absent; with --node: tools in that node data dir ' +
      '(claude, codex): current version and installed ones',
    options: { node: { type: 'string', value: '<node>', description: 'node name or ULID' }, ...projectOption },
    async run(ctx) {
      const node = ctx.str('node');
      if (!node) {
        const project = ctx.str('project');
        const list = await ctx.call('getToolList', { query: project ? { project } : {} });
        ctx.print(list, () => toolListLines(list));
        return;
      }
      const res = await ctx.call('getNodeTools', { params: { id: nodeOf(node) } });
      ctx.print(res, () => nodeToolLines(res.tools));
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
