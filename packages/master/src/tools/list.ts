/**
 * The tool lists (SPEC §17.32.1, task VM-872): `tools.preinstall` (global layer, every node) and a project's
 * `tools.project` are the only lists owners and agents edit; the Nix profiles are derived from them
 * (`packages/service.ts`). `POST /tools/list` resolves what the caller typed — a catalog name, a nixpkgs attribute or
 * `nix:<attr>` — and patches the right layer:
 * - a catalog name stays itself; an attribute a `nix` catalog entry has becomes that entry's name;
 * - any other attribute becomes a new `tools.custom` entry when the owner or the global controller adds it (the
 *   catalog is global and owner-curated), else a `nix:<attr>` entry (project controllers);
 * - a project list takes `nix` entries only until runs install a project list's npm tools and MCP servers
 *   (`tools.require` covers those meanwhile).
 */
import {
  NIX_ATTR,
  NIX_ENTRY_PREFIX,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type JsonObject,
  type Project,
  type ToolList,
  type ToolListChange,
  type ToolListEntry,
} from '@vibem/shared';
import type { ConfigService } from '../config/index.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { projectTools } from '../packages/service.js';
import { catalogEntries } from './preinstall.js';

/** Who edits a list (the API's grant, reduced to what matters here). */
export type ToolListEditor =
  { kind: 'owner'; actor: string } | { kind: 'controller'; project: string | null; actor: string };

export interface ToolListServiceOptions {
  repos: Pick<Repositories, 'config' | 'projects'>;
  config: Pick<ConfigService, 'patchGlobal' | 'patchProject'>;
  /** Refuses attributes the indexed nixpkgs revision does not have (no index → nothing is checked). */
  assertKnown?: (attrs: readonly string[], path?: string) => Promise<void>;
  /** nixpkgs descriptions of attributes for new custom entries (no index → a generic text). */
  describe?: (attrs: readonly string[]) => Promise<Map<string, string>>;
  /** Called with the nixpkgs attributes of removed entries (global pins of unlisted packages go, task 307). */
  onRemoved?: (attrs: readonly string[], actor: string) => void;
}

/** A custom entry name for a nixpkgs attribute: lower case, `.`/`+` → `-`, cut to 64, `-2`… on a collision. */
export function customNameFor(attr: string, taken: ReadonlySet<string>): string {
  const base =
    attr
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 60)
      .replace(/-+$/, '') || 'pkg';
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

export class ToolListService {
  constructor(private readonly opts: ToolListServiceOptions) {}

  private globalTools(): Config['tools'] {
    const global = this.opts.repos.config.get()?.data as ConfigOverrides | undefined;
    return resolveConfig(global ? { global } : {}).config.tools;
  }

  private project(ref: string | undefined): Project | undefined {
    if (!ref) return undefined;
    const project = this.opts.repos.projects.resolve(ref);
    if (!project) throw HttpError.notFound('project not found');
    return project;
  }

  /** `GET /tools/list[?project=]`: the list's entries with what the catalog says about them. */
  get(projectRef?: string): ToolList {
    const project = this.project(projectRef);
    const g = this.globalTools();
    const entries = project ? (projectTools(this.opts.repos, project)?.project ?? []) : g.preinstall;
    return this.view(project, entries, g.custom, []);
  }

  /** `POST /tools/list`: adds and removes entries of the global list or a project's list in one config change each. */
  async edit(who: ToolListEditor, change: ToolListChange): Promise<ToolList> {
    const add = change.add ?? [];
    const remove = change.remove ?? [];
    if (add.length === 0 && remove.length === 0) {
      throw new HttpError(400, 'validation_failed', 'nothing to add or remove');
    }
    // A project controller edits its own project's list; the global list is the owner's and the global controller's.
    const ownProject = who.kind === 'controller' ? who.project : null;
    const project = this.project(change.project ?? ownProject ?? undefined);
    if (ownProject && project?.id !== ownProject) {
      throw new HttpError(403, 'forbidden', 'this token is confined to another project');
    }
    const curates = who.kind === 'owner' || (who.kind === 'controller' && who.project === null);
    const g = this.globalTools();
    const entries = catalogEntries(g.custom);
    const byName = new Map(entries.map((e) => [e.name, e]));
    const byAttr = new Map<string, string>();
    for (const e of entries) if (e.source === 'nix' && e.attr && !byAttr.has(e.attr)) byAttr.set(e.attr, e.name);

    const attrsToCheck: string[] = [];
    const resolved: string[] = [];
    const newCustom: Record<string, { attr: string; category: string; description: string }> = {};
    const taken = new Set(byName.keys());
    for (const raw of add) {
      const item = raw.trim();
      const catalog = byName.get(item);
      if (catalog && !item.startsWith(NIX_ENTRY_PREFIX)) {
        if (project && catalog.source !== 'nix') {
          throw new HttpError(
            400,
            'validation_failed',
            `${item} is not a Nix package: a project's tool list takes Nix packages for now; ` +
              `npm tools and MCP servers a project needs go into tools.require (vibem config set tools.require …)`,
            [{ path: 'body.add', message: `${item} has source ${catalog.source}` }],
          );
        }
        resolved.push(item);
        continue;
      }
      const attr = item.startsWith(NIX_ENTRY_PREFIX) ? item.slice(NIX_ENTRY_PREFIX.length) : item;
      if (!NIX_ATTR.test(attr)) {
        throw new HttpError(400, 'validation_failed', `not a catalog tool or nixpkgs attribute: ${item}`, [
          { path: 'body.add', message: 'expected a catalog name, a nixpkgs attribute or nix:<attr>' },
        ]);
      }
      const named = byAttr.get(attr);
      if (named) {
        resolved.push(named);
        continue;
      }
      attrsToCheck.push(attr);
      if (curates) {
        const name = customNameFor(attr, taken);
        taken.add(name);
        newCustom[name] = { attr, category: 'custom', description: `nixpkgs ${attr} (added to the tool list)` };
        resolved.push(name);
      } else {
        resolved.push(`${NIX_ENTRY_PREFIX}${attr}`);
      }
    }
    if (attrsToCheck.length) await this.opts.assertKnown?.(attrsToCheck, 'body.add');
    if (Object.keys(newCustom).length && this.opts.describe) {
      const texts = await this.opts.describe(Object.values(newCustom).map((c) => c.attr));
      for (const c of Object.values(newCustom)) {
        const text = texts.get(c.attr)?.trim();
        if (text) c.description = text.slice(0, 300);
      }
    }

    const current = project ? (projectTools(this.opts.repos, project)?.project ?? []) : g.preinstall;
    const drop = new Set<string>();
    const droppedAttrs = new Set<string>();
    for (const raw of remove) {
      const item = raw.trim();
      const attr = item.startsWith(NIX_ENTRY_PREFIX) ? item.slice(NIX_ENTRY_PREFIX.length) : item;
      for (const entry of current) {
        const entryAttr = entry.startsWith(NIX_ENTRY_PREFIX)
          ? entry.slice(NIX_ENTRY_PREFIX.length)
          : byName.get(entry)?.source === 'nix'
            ? byName.get(entry)!.attr
            : undefined;
        if (entry === item || entryAttr === attr) {
          drop.add(entry);
          if (entryAttr) droppedAttrs.add(entryAttr);
        }
      }
    }
    const next = [...new Set([...current.filter((e) => !drop.has(e)), ...resolved])];
    const added = Object.keys(newCustom);
    if (project) {
      // A custom entry is global (the catalog); the project's list is its own layer.
      if (added.length) {
        this.opts.config.patchGlobal({ tools: { custom: newCustom } } as unknown as JsonObject, who.actor);
      }
      this.opts.config.patchProject(project, { tools: { project: next } } as unknown as JsonObject, who.actor);
    } else {
      this.opts.config.patchGlobal(
        { tools: { preinstall: next, ...(added.length ? { custom: newCustom } : {}) } } as unknown as JsonObject,
        who.actor,
      );
    }
    if (droppedAttrs.size) this.opts.onRemoved?.([...droppedAttrs], who.actor);
    return this.view(project, next, { ...g.custom, ...this.globalTools().custom }, added);
  }

  private view(
    project: Project | undefined,
    list: readonly string[],
    custom: Config['tools']['custom'],
    added: string[],
  ): ToolList {
    const byName = new Map(catalogEntries(custom).map((e) => [e.name, e]));
    const entries: ToolListEntry[] = list.map((entry) => {
      if (entry.startsWith(NIX_ENTRY_PREFIX)) {
        return {
          entry,
          source: 'nix',
          attr: entry.slice(NIX_ENTRY_PREFIX.length),
          catalog: false,
          custom: false,
          category: null,
          description: null,
        };
      }
      const e = byName.get(entry);
      return {
        entry,
        source: e?.source ?? 'unknown',
        attr: e?.source === 'nix' ? (e.attr ?? null) : null,
        catalog: !!e,
        custom: e?.custom === true,
        category: e?.category ?? null,
        description: e?.description ?? null,
      };
    });
    return {
      scope: project ? 'project' : 'global',
      project_id: project?.id ?? null,
      entries,
      custom_added: added,
    };
  }
}
