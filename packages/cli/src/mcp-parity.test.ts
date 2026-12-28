// CLI ↔ MCP parity (task VM-854): the CLI is the controllers' primary interface and `vibem-mcp` is generated from
// the same route table (`@vibem/shared` routes → `allMcpTools()`), so every API operation a CLI command calls has an
// MCP tool of the same operation — unless it is on an explicit list below, with the reason. A new CLI command on a
// route MCP leaves out, or a command whose operations this scan cannot see, fails here instead of MCP lagging behind.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allMcpTools, MCP_EXCLUDED_GROUPS, routes, type OperationId } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from './commands/index.js';

/** Commands that call no API operation by design. */
const LOCAL_COMMANDS: Record<string, string> = {
  version: 'prints the CLI build',
  completion: 'prints a shell completion script',
  'self-update': 'updates the native install on this machine',
};

/** Operations the CLI calls that have no MCP tool on purpose (besides the groups in MCP_EXCLUDED_GROUPS). */
const CLI_ONLY_OPS: Partial<Record<OperationId, string>> = {
  getHealth: 'public route (no token): `vibem status`',
  getVersion: 'public route (no token): `vibem status`',
  setDangerSwitch: "owner-only danger switches: never a model's tool",
  uploadArtifact: 'raw binary body; MCP sessions attach files with add_task_attachments ({path})',
  getCiArtifactZip: 'raw binary answer (VM-3094); the op ci.artifacts lists the artifacts',
  uploadAttachment: 'raw binary body (VM-2106); MCP sessions attach files inline as {path}',
};

const SRC = new URL('.', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

/** Top-level declarations of the CLI sources (`function x`, `const x =`) → their source text. */
function declarations(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of sources(SRC)) {
    const src = readFileSync(file, 'utf8');
    const starts = [...src.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function\*?\s+(\w+)|const\s+(\w+)\s*[:=])/gm)].map(
      (m) => [m.index, (m[1] ?? m[2])!] as const,
    );
    starts.forEach(([at, name], i) => {
      out.set(name, (out.get(name) ?? '') + src.slice(at, starts[i + 1]?.[0] ?? src.length));
    });
  }
  return out;
}

const ROUTES = routes as unknown as Record<string, { method: string; path: string; tags: readonly string[] }>;

/** The route of a raw request (`raw(ctx, 'GET', `/nodes/${…}/logs?…`)`), by method and path shape. */
function rawRoute(method: string, template: string): string | undefined {
  const segs = template.split('?')[0]!.split('/').filter(Boolean);
  return Object.entries(ROUTES).find(([, r]) => {
    const rs = r.path.split('/').filter(Boolean);
    return (
      r.method === method &&
      rs.length === segs.length &&
      rs.every((s, i) => (s.startsWith(':') ? segs[i]!.includes('${') : s === segs[i]))
    );
  })?.[0];
}

/**
 * The operations a source text names — `ctx.call('op')`, op names in lookup tables (`ACTION_OPS`), `.ops.op(` and
 * raw requests — following the helpers and constants it references.
 */
function operationsOf(src: string, decls: Map<string, string>, seen = new Set<string>()): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/['"](\w+)['"]/g)) if (m[1]! in ROUTES) out.add(m[1]!);
  for (const m of src.matchAll(/\.ops\.(\w+)\(/g)) if (m[1]! in ROUTES) out.add(m[1]!);
  for (const m of src.matchAll(/\braw\)?\(\s*ctx,\s*['"](\w+)['"],\s*`([^`]*)`/g)) {
    const op = rawRoute(m[1]!, m[2]!);
    if (op) out.add(op);
  }
  for (const m of src.matchAll(/\b([A-Za-z_]\w*)\b/g)) {
    const name = m[1]!;
    if (seen.has(name) || !decls.has(name)) continue;
    seen.add(name);
    for (const op of operationsOf(decls.get(name)!, decls, seen)) out.add(op);
  }
  return out;
}

describe('every CLI command has an MCP twin (task VM-854)', () => {
  const decls = declarations();
  const tools = new Set<string>(allMcpTools().map((t) => t.operationId));
  const byCommand = COMMANDS.map((c) => ({
    name: c.path.join(' '),
    ops: [...operationsOf(`${c.run.toString()}\n${c.details?.toString() ?? ''}`, decls)],
  }));

  it('finds the operations of every command (or it is local by design)', () => {
    const blind = byCommand.filter((c) => c.ops.length === 0 && !(c.name in LOCAL_COMMANDS)).map((c) => c.name);
    expect(blind, 'commands whose API operations the scan cannot see: name them in LOCAL_COMMANDS or fix').toEqual([]);
    for (const name of Object.keys(LOCAL_COMMANDS))
      expect(
        byCommand.some((c) => c.name === name),
        name,
      ).toBe(true);
  });

  it('every operation a CLI command calls is an MCP tool, or excluded on purpose', () => {
    const missing = byCommand.flatMap((c) =>
      c.ops
        .filter((op) => !tools.has(op) && !(op in CLI_ONLY_OPS))
        .filter((op) => !MCP_EXCLUDED_GROUPS.includes(ROUTES[op]!.tags[0] ?? ''))
        .map((op) => `${c.name} → ${op}`),
    );
    expect(missing, 'add the route to MCP (it is generated from routes) or list it in CLI_ONLY_OPS').toEqual([]);
  });

  it('the exclusion list is current: each entry is a CLI operation without a tool', () => {
    const used = new Set(byCommand.flatMap((c) => c.ops));
    for (const op of Object.keys(CLI_ONLY_OPS)) {
      expect(op in ROUTES, `${op} is a route`).toBe(true);
      expect(tools.has(op), `${op} has an MCP tool now: drop it from CLI_ONLY_OPS`).toBe(false);
      expect(used.has(op), `${op} is not called by the CLI any more: drop it from CLI_ONLY_OPS`).toBe(true);
    }
  });

  it('sees the known shapes: table-driven task actions, project actions, raw uploads', () => {
    const ops = (name: string) => byCommand.find((c) => c.name === name)?.ops ?? [];
    expect(ops('task review')).toContain('reviewTask');
    expect(ops('project pause')).toContain('pauseProject');
    expect(ops('handoff')).toContain('writeHandoff');
    expect(ops('artifact add')).toEqual(expect.arrayContaining(['uploadArtifact', 'addTaskAttachments']));
    expect(ops('task ls')).toContain('listTasks');
  });
});
