/**
 * Config API (SPEC §5): the global layer (single row) and per-project overrides, changed by JSON Merge Patch,
 * validated on write (unknown keys and bad values → 400 with paths), effective config with provenance, `If-Match`,
 * entity history (by the repositories) and `config.changed` audit events with the changed paths.
 */
import {
  applyMergePatch,
  pruneEmptyObjects,
  changedConfigPaths,
  ConfigValidationError,
  resolveConfig,
  RUNTIME_MAPPED_FORBID,
  validateConfigOverrides,
  WORK_MODES,
  type ConfigDocument,
  type ConfigOverrides,
  type JsonObject,
  type Project,
} from '@vibem/shared';
import type { MasterDatabase, Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';

export interface ConfigServiceOptions {
  db: Pick<MasterDatabase, 'transaction'> & { repos: Pick<Repositories, 'config' | 'projects'> };
  events?: EventBus;
}

export interface ConfigView {
  effective?: boolean | undefined;
  explain?: boolean | undefined;
}

function validationError(where: string, errors: { path: string; message: string }[]): HttpError {
  return new HttpError(
    400,
    'validation_failed',
    `invalid ${where} config`,
    errors.map((e) => ({ path: `body.${e.path}`, message: e.message })),
  );
}

/**
 * Security policy only the owner changes (task 306): a controller token that patches one of these paths gets 403 —
 * otherwise a controller could lift the gates, let agents install any package, open the run network or run as root.
 */
export const OWNER_ONLY_CONFIG_PATHS = [
  'gates',
  'gate_hooks',
  'packages.agent_policy',
  'network',
  'run_as',
  'docker_in_run',
] as const;

/** Who writes a config patch; internal callers (setup, deploy) act as the owner. */
export interface ConfigWriter {
  owner: boolean;
}

type Layers = { global: ConfigOverrides; project?: ConfigOverrides };

/**
 * Runtime-mapped forbid values (`prompt_builder.<mode>.forbid`: network, sudo, system_packages) that the effective
 * config loses between `before` and `after` — removing them widens the run network or lets `run_as: root` take
 * effect, so it is owner-only like the keys they map to (task 312). Adding them only narrows and stays allowed.
 */
function liftedRuntimeForbids(before: Layers, after: Layers): string[] {
  const forbids = (layers: Layers) => resolveConfig(layers).config.prompt_builder;
  const was = forbids(before);
  const now = forbids(after);
  const lifted: string[] = [];
  for (const mode of WORK_MODES) {
    for (const value of RUNTIME_MAPPED_FORBID) {
      if (was[mode].forbid.includes(value) && !now[mode].forbid.includes(value)) {
        lifted.push(`prompt_builder.${mode}.forbid[${value}]`);
      }
    }
  }
  return lifted;
}

function checkOwnerOnly(paths: readonly string[], writer: ConfigWriter, layers?: () => [Layers, Layers]): void {
  if (writer.owner) return;
  const denied = paths.filter((p) => OWNER_ONLY_CONFIG_PATHS.some((o) => p === o || p.startsWith(`${o}.`)));
  if (layers && paths.some((p) => p === 'prompt_builder' || p.startsWith('prompt_builder.'))) {
    denied.push(...liftedRuntimeForbids(...layers()));
  }
  if (denied.length > 0) {
    throw new HttpError(403, 'forbidden', `only the owner can change ${denied.join(', ')}`, {
      paths: denied,
    });
  }
}

export class ConfigService {
  constructor(private readonly opts: ConfigServiceOptions) {}

  private get repos() {
    return this.opts.db.repos;
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.events
      ? this.opts.events.atomic(() => this.opts.db.transaction(fn))
      : this.opts.db.transaction(fn);
  }

  private globalData(): JsonObject {
    return this.repos.config.get()?.data ?? {};
  }

  private view(layers: { global: JsonObject; project?: JsonObject }, view: ConfigView) {
    if (!view.effective && !view.explain) return {};
    try {
      const resolved = resolveConfig(layers as { global: ConfigOverrides; project?: ConfigOverrides });
      return {
        effective: resolved.config as unknown as JsonObject,
        ...(view.explain ? { explain: resolved.explain } : {}),
      };
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        throw new HttpError(500, 'internal', `stored ${err.layer} config is invalid: ${err.message}`);
      }
      throw err;
    }
  }

  global(view: ConfigView = {}): ConfigDocument {
    const stored = this.repos.config.get();
    const data = stored?.data ?? {};
    return {
      layer: 'global',
      project_id: null,
      data,
      version: stored?.version ?? 0,
      updated_at: stored?.updated_at ?? null,
      ...this.view({ global: data }, view),
    };
  }

  project(project: Project, view: ConfigView = {}): ConfigDocument {
    return {
      layer: 'project',
      project_id: project.id,
      data: project.config_overrides,
      version: project.version,
      updated_at: null,
      ...this.view({ global: this.globalData(), project: project.config_overrides }, view),
    };
  }

  /** Applies a merge patch to the global layer; `ifMatch` against the config row version (0 = not yet stored). */
  patchGlobal(
    patch: JsonObject,
    actor: string,
    ifMatch?: number[],
    view: ConfigView = {},
    writer: ConfigWriter = { owner: true },
  ): ConfigDocument {
    return this.atomic(() => {
      const stored = this.repos.config.get();
      checkVersion({ version: stored?.version ?? 0 }, ifMatch);
      const before = stored?.data ?? {};
      const next = this.validated('global', pruneEmptyObjects(applyMergePatch(before, patch)), (doc) => ({
        global: doc,
      }));
      const paths = changedConfigPaths(before, next);
      checkOwnerOnly(paths, writer, () => [{ global: before as ConfigOverrides }, { global: next as ConfigOverrides }]);
      if (paths.length > 0) {
        this.repos.config.put(next);
        this.opts.events?.publish({
          type: 'config.changed',
          actor,
          summary: `global config changed: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}`,
          data: { layer: 'global', paths },
        });
      }
      return this.global(view);
    });
  }

  /** Applies a merge patch to a project's overrides; `ifMatch` against the project version. */
  patchProject(
    project: Project,
    patch: JsonObject,
    actor: string,
    ifMatch?: number[],
    view: ConfigView = {},
    writer: ConfigWriter = { owner: true },
  ): ConfigDocument {
    return this.atomic(() => {
      const current = this.repos.projects.get(project.id) ?? project;
      checkVersion(current, ifMatch);
      const before = current.config_overrides;
      const global = this.globalData();
      const next = this.validated('project', pruneEmptyObjects(applyMergePatch(before, patch)), (doc) => ({
        global,
        project: doc,
      }));
      const paths = changedConfigPaths(before, next);
      checkOwnerOnly(paths, writer, () => [
        { global: global as ConfigOverrides, project: before as ConfigOverrides },
        { global: global as ConfigOverrides, project: next as ConfigOverrides },
      ]);
      let updated = current;
      if (paths.length > 0) {
        updated = this.repos.projects.update(project.id, { config_overrides: next }) ?? current;
        this.opts.events?.publish({
          type: 'config.changed',
          project_id: project.id,
          actor,
          summary: `config of ${project.name} changed: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ', …' : ''}`,
          data: { layer: 'project', paths },
        });
      }
      return this.project(updated, view);
    });
  }

  /** Validates a layer on its own and as part of the effective config (400 with dotted paths). */
  private validated(
    layer: 'global' | 'project',
    doc: unknown,
    layers: (doc: ConfigOverrides) => { global: unknown; project?: unknown },
  ): JsonObject {
    const v = validateConfigOverrides(doc);
    if (!v.ok) throw validationError(layer, v.errors);
    try {
      resolveConfig(layers(v.value) as Parameters<typeof resolveConfig>[0]);
    } catch (err) {
      if (err instanceof ConfigValidationError) throw validationError(layer, err.errors);
      throw err;
    }
    return doc as JsonObject;
  }
}
