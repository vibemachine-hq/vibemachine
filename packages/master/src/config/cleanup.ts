/**
 * An entity went away (task VM-124 part 2, VM-234): its name leaves every setting that names it — lists lose the name,
 * a setting holding only it is cleared — in the global config and every project's overrides (or the layers given).
 * Each layer where that emptied a list or cleared a setting gets one low-urgency `health` item
 * (`config-ref-cleared:<kind>:<name>:<layer>`), so the owner sees what now falls back to its default.
 */
import { CONFIG_REFS, type ConfigRefKind } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { HealthItems } from '../inbox/health.js';
import { removeFromLayers } from './refs.js';

export interface ClearedRefs {
  /** Layers changed (`global`, project slugs). */
  changed: string[];
  /** Layers where a list became empty or a setting was cleared. */
  emptied: string[];
}

export function clearDeletedRefs(
  deps: {
    repos: Pick<Repositories, 'config' | 'projects' | 'inbox'>;
    events?: Pick<EventBus, 'publish'> | undefined;
    now?: () => number;
  },
  kind: ConfigRefKind,
  name: string,
  /** Only these layers (`global`, project ids); default every layer. */
  only?: { global: boolean; projectIds?: readonly string[] },
): ClearedRefs {
  const repos = only
    ? {
        config: only.global
          ? deps.repos.config
          : ({ get: () => undefined, put: () => undefined } as unknown as Repositories['config']),
        projects: {
          list: () => deps.repos.projects.list().filter((p) => only.projectIds?.includes(p.id) ?? false),
          update: (id: string, patch: Parameters<Repositories['projects']['update']>[1]) =>
            deps.repos.projects.update(id, patch),
        } as unknown as Repositories['projects'],
      }
    : deps.repos;
  const changed = new Set<string>();
  const emptied = new Set<string>();
  const paths: Record<string, string[]> = {};
  for (const ref of CONFIG_REFS.filter((r) => r.kind === kind)) {
    const r = removeFromLayers(repos, ref.path, name);
    for (const l of r.changed) {
      changed.add(l);
      (paths[l] ??= []).push(ref.path);
    }
    for (const l of r.emptied) emptied.add(l);
  }
  const health = new HealthItems({ repos: deps.repos, events: deps.events, ...(deps.now ? { now: deps.now } : {}) });
  for (const layer of emptied) {
    const project = layer === 'global' ? undefined : deps.repos.projects.list().find((p) => p.slug === layer);
    const where = layer === 'global' ? 'the global config' : `project ${layer}`;
    health.raise({
      key: `config-ref-cleared:${kind}:${name}:${layer}`,
      title: `Settings lost ${kind} ${name}${layer === 'global' ? '' : ` in ${layer}`}`,
      context:
        `${kind} ${name} was deleted, so it was removed from ${(paths[layer] ?? []).map((p) => `\`${p}\``).join(', ')} ` +
        `in ${where}. A list it was the only entry of is now empty (nothing of that kind for that mode); a setting ` +
        `that held only it is cleared, so the next layer or the default applies. Check it in Settings` +
        `${layer === 'global' ? ' (/settings)' : ` of ${layer}`}.`,
      urgency: 'low',
      ...(project ? { project_id: project.id } : {}),
    });
  }
  return { changed: [...changed], emptied: [...emptied] };
}
