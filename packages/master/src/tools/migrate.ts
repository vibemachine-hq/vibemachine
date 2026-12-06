/**
 * Moves the legacy package lists into the tool lists (SPEC §17.32.1, task VM-873): an owner action, a dry run first.
 * - global layer: `packages.shared` attributes not covered by a `nix` entry of `tools.preinstall` join it — as the
 *   catalog name that has the attribute (unless a node excludes that name: then `nix:<attr>`, since exclusions are
 *   by name and the legacy list ignored them), else as a new custom entry (the owner's own list);
 *   `packages.project` of the global layer (a default for projects) joins the global `tools.project`;
 * - `tools.require` (read as an alias of `tools.project` since runs install a project list's npm tools and MCP
 *   servers, VM-896) joins `tools.project` of the same layer;
 * - every project layer that sets `packages.project`, `tools.project` or `tools.require`: its `tools.project` becomes
 *   the project's effective tool list plus its effective legacy list (catalog names or `nix:<attr>`, no new catalog
 *   entries) and its effective `tools.require`, so a list the project inherited is not hidden by its own;
 * - a project layer's `packages.shared` (accepted there, but only the global layer's is read) is dropped (VM-916);
 * - the legacy keys are dropped from those layers. `packages.catalog` (the agent allowlist), pins and the revision
 *   stay.
 * The derived Nix profiles are computed before and after for every node and the cluster view; apply refuses when any
 * would lose a package. Each layer is one config change (history, undo).
 */
import {
  NIX_ENTRY_PREFIX,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type JsonObject,
  type Node,
  type Project,
  type ToolMigration,
} from '@vibem/shared';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { desiredPackages } from '../packages/service.js';
import { customNameFor } from './list.js';
import { catalogEntries } from './preinstall.js';

type Repos = Pick<Repositories, 'config' | 'projects'> & Partial<Pick<Repositories, 'nodes'>>;

export interface ToolMigrationOptions {
  repos: Repos;
  config: Pick<ConfigService, 'patchGlobal' | 'patchProject'>;
  /** nixpkgs descriptions for new custom entries (no index → a generic text). */
  describe?: (attrs: readonly string[]) => Promise<Map<string, string>>;
}

type Layer = Record<string, unknown> & {
  tools?: Record<string, unknown>;
  packages?: Record<string, unknown>;
};

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

function resolve(global: Layer | undefined, project?: Layer): Config | null {
  try {
    return resolveConfig({
      ...(global ? { global: global as ConfigOverrides } : {}),
      ...(project ? { project: project as ConfigOverrides } : {}),
    }).config;
  } catch {
    return null;
  }
}

/** Profiles (scope → attrs) per node and for the cluster view, of a config state. */
function profiles(
  global: Layer | undefined,
  projects: Project[],
  nodes: Pick<Node, 'id' | 'name'>[],
): Map<string, Set<string>> {
  const repos = {
    config: { get: () => (global ? { data: global, version: 1, updated_at: '' } : null) },
    projects: { list: () => projects },
  } as unknown as Pick<Repositories, 'config' | 'projects'>;
  const out = new Map<string, Set<string>>();
  for (const node of [undefined, ...nodes]) {
    for (const p of desiredPackages(repos, node).profiles) {
      // Pins render as attr@commit; the comparison is about attributes.
      out.set(`${node?.id ?? ''}|${p.project_id ?? ''}`, new Set(p.attrs.map((a) => a.split('@')[0]!)));
    }
  }
  return out;
}

export class ToolMigrationService {
  constructor(private readonly opts: ToolMigrationOptions) {}

  async migrate(dryRun: boolean, actor: string): Promise<ToolMigration> {
    const repos = this.opts.repos;
    const globalBefore = clone(repos.config.get()?.data as Layer | undefined) ?? {};
    const projects = repos.projects.list().filter((p) => p.status !== 'archived');
    const nodes = repos.nodes?.list() ?? [];
    const g = resolve(globalBefore);
    if (!g) throw HttpError.conflict('the global config is invalid; fix it before migrating');
    const custom = g.tools.custom;
    const entries = catalogEntries(custom);
    const excluded = new Set(Object.values(g.tools.exclude).flat());
    const byAttr = new Map<string, string>();
    for (const e of entries) if (e.source === 'nix' && e.attr && !byAttr.has(e.attr)) byAttr.set(e.attr, e.name);
    const asEntry = (attr: string) => {
      const name = byAttr.get(attr);
      return name && !excluded.has(name) ? name : `${NIX_ENTRY_PREFIX}${attr}`;
    };
    const attrOf = (entry: string) =>
      entry.startsWith(NIX_ENTRY_PREFIX)
        ? entry.slice(NIX_ENTRY_PREFIX.length)
        : entries.find((e) => e.name === entry && e.source === 'nix')?.attr;

    // Global layer.
    const globalAfter = clone(globalBefore);
    const gTools = (globalAfter.tools ??= {}) as Record<string, unknown>;
    const gPackages = globalAfter.packages;
    const newCustom: Record<string, { attr: string; category: string; description: string }> = {};
    const shared = Array.isArray(gPackages?.shared) ? (gPackages.shared as string[]) : [];
    if (shared.length) {
      const covered = new Set(g.tools.preinstall.map(attrOf).filter(Boolean));
      const taken = new Set([...entries.map((e) => e.name), ...excluded]);
      const added: string[] = [];
      for (const attr of shared) {
        if (covered.has(attr)) continue;
        const name = byAttr.get(attr);
        if (name && !excluded.has(name)) added.push(name);
        else if (name) added.push(`${NIX_ENTRY_PREFIX}${attr}`);
        else {
          const fresh = customNameFor(attr, taken);
          taken.add(fresh);
          newCustom[fresh] = { attr, category: 'custom', description: `nixpkgs ${attr} (moved from packages.shared)` };
          added.push(fresh);
        }
        covered.add(attr);
      }
      gTools.preinstall = [...new Set([...g.tools.preinstall, ...added])];
    }
    if (Object.keys(newCustom).length) {
      if (this.opts.describe) {
        const texts = await this.opts.describe(Object.values(newCustom).map((c) => c.attr));
        for (const c of Object.values(newCustom)) {
          const t = texts.get(c.attr)?.trim();
          if (t) c.description = t.slice(0, 300);
        }
      }
      gTools.custom = { ...((gTools.custom as object | undefined) ?? {}), ...newCustom };
    }
    const globalLegacyProject = Array.isArray(gPackages?.project) ? (gPackages.project as string[]) : [];
    if (globalLegacyProject.length) {
      const current = Array.isArray(gTools.project) ? (gTools.project as string[]) : [];
      gTools.project = [...new Set([...current, ...globalLegacyProject.map(asEntry)])];
    }
    const globalRequire = Array.isArray(gTools.require) ? (gTools.require as string[]) : [];
    if (gTools.require !== undefined) {
      if (globalRequire.length) {
        const current = Array.isArray(gTools.project) ? (gTools.project as string[]) : [];
        gTools.project = [...new Set([...current, ...globalRequire])];
      }
      delete gTools.require;
    }
    if (gPackages) {
      delete gPackages.shared;
      delete gPackages.project;
      if (Object.keys(gPackages).length === 0) delete globalAfter.packages;
    }
    if (Object.keys(gTools).length === 0) delete globalAfter.tools;

    // Project layers.
    const projectChanges: { project: Project; before: Layer; after: Layer }[] = [];
    for (const project of projects) {
      const before = (clone(project.config_overrides) ?? {}) as Layer;
      const setsLegacy = before.packages?.project !== undefined;
      const setsTools = before.tools?.project !== undefined || before.tools?.require !== undefined;
      // `packages.shared` counts on the global layer only (the shared profile); a project layer's copy was accepted
      // but never read, so it is dropped without moving anywhere (VM-916).
      const straySharedList = before.packages?.shared !== undefined;
      if (!setsLegacy && !setsTools && !straySharedList) continue;
      const eff = resolve(globalBefore, before);
      if (!eff) continue; // an invalid project config wants nothing today; the config API reports it
      const after = clone(before);
      if (setsLegacy || setsTools) {
        const tools = (after.tools ??= {}) as Record<string, unknown>;
        tools.project = [
          ...new Set([...eff.tools.project, ...eff.packages.project.map(asEntry), ...eff.tools.require]),
        ];
        delete tools.require;
      }
      if (after.packages) {
        delete after.packages.project;
        delete after.packages.shared;
        if (Object.keys(after.packages).length === 0) delete after.packages;
      }
      if (JSON.stringify(after) !== JSON.stringify(before)) projectChanges.push({ project, before, after });
    }

    // Profiles before and after.
    const afterProjects = projects.map((p) => {
      const c = projectChanges.find((x) => x.project.id === p.id);
      return c ? { ...p, config_overrides: c.after as Project['config_overrides'] } : p;
    });
    const was = profiles(globalBefore, projects, nodes);
    const now = profiles(globalAfter, afterProjects, nodes);
    const nodeName = new Map(nodes.map((n) => [n.id, n.name]));
    const rows: ToolMigration['profiles'] = [];
    for (const key of new Set([...was.keys(), ...now.keys()])) {
      const [nodeId, projectId] = key.split('|') as [string, string];
      const before = [...(was.get(key) ?? [])].sort();
      const after = [...(now.get(key) ?? [])].sort();
      const lost = before.filter((a) => !now.get(key)?.has(a));
      rows.push({
        node_id: nodeId || null,
        node_name: nodeId ? (nodeName.get(nodeId) ?? null) : null,
        scope: projectId ? 'project' : 'shared',
        project_id: projectId || null,
        before,
        after,
        lost,
      });
    }
    const losing = rows.filter((r) => r.lost.length > 0);
    const layers: ToolMigration['layers'] = [];
    const changedGlobal = JSON.stringify(globalBefore) !== JSON.stringify(globalAfter);
    if (changedGlobal) {
      layers.push({
        layer: 'global',
        project_id: null,
        project: null,
        before: pick(globalBefore),
        after: pick(globalAfter),
      });
    }
    for (const c of projectChanges) {
      layers.push({
        layer: 'project',
        project_id: c.project.id,
        project: c.project.slug,
        before: pick(c.before),
        after: pick(c.after),
      });
    }
    const result: ToolMigration = { dry_run: dryRun, applied: false, layers, profiles: rows, custom_added: [] };
    result.custom_added = Object.keys(newCustom);
    if (dryRun || layers.length === 0) return result;
    if (losing.length) {
      throw HttpError.conflict(
        `the migration would remove packages (${losing
          .map((r) => `${r.lost.join(', ')} from ${r.project_id ?? 'shared'}${r.node_name ? ` on ${r.node_name}` : ''}`)
          .join('; ')}); nothing changed`,
        { reason: 'profiles_shrink' },
      );
    }
    if (changedGlobal) {
      this.opts.config.patchGlobal(mergePatch(globalBefore, globalAfter), actor);
    }
    for (const c of projectChanges) {
      const fresh = repos.projects.get(c.project.id) ?? c.project;
      this.opts.config.patchProject(fresh, mergePatch(c.before, c.after), actor);
    }
    return { ...result, applied: true };
  }
}

/** The parts of a layer the migration touches, for the diff. */
function pick(layer: Layer): JsonObject {
  const tools = layer.tools ?? {};
  const packages = layer.packages ?? {};
  const out: Record<string, unknown> = {};
  for (const k of ['preinstall', 'project', 'custom', 'require'] as const)
    if (tools[k] !== undefined) out[`tools.${k}`] = tools[k];
  for (const k of ['shared', 'project'] as const) {
    if (packages[k] !== undefined) out[`packages.${k}`] = packages[k];
  }
  return out as JsonObject;
}

/** A merge patch for the touched keys (null deletes a key, RFC 7396). */
function mergePatch(before: Layer, after: Layer): JsonObject {
  const tools: Record<string, unknown> = {};
  for (const k of ['preinstall', 'project', 'custom', 'require'] as const) {
    if (JSON.stringify(before.tools?.[k]) !== JSON.stringify(after.tools?.[k])) tools[k] = after.tools?.[k] ?? null;
  }
  const packages: Record<string, unknown> = {};
  for (const k of ['shared', 'project'] as const) {
    if (before.packages?.[k] !== undefined && after.packages?.[k] === undefined) packages[k] = null;
  }
  return {
    ...(Object.keys(tools).length ? { tools } : {}),
    ...(Object.keys(packages).length ? { packages } : {}),
  } as JsonObject;
}
