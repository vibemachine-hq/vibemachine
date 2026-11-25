// Project id → slug and task id → key mapping for readable text output (tasks 245, 251, 255).
import type { Context } from '../context.js';

/** Project id → slug; ids stay in the output when the project is unknown or not visible. */
export type Slugs = Map<string, string>;

/**
 * Adds the slugs of every project to `slugs` with one list call, only when `needed` and not in `--json` mode.
 * Failures keep the ids: a scoped token may not list projects — ULIDs are still correct, just less readable.
 */
export async function loadProjectSlugs(ctx: Context, needed: boolean, slugs: Slugs = new Map()): Promise<Slugs> {
  if (!needed || ctx.json || slugs.size > 0) return slugs;
  try {
    const page = await ctx.call('listProjects', { query: { limit: 500 } as never });
    for (const p of page.items as { id: string; slug: string }[]) slugs.set(p.id, p.slug);
  } catch {
    // keep the ids
  }
  return slugs;
}

/** The project id of a `controller:<project id>` scope, else undefined. */
export function scopeProject(scope: string): string | undefined {
  const m = /^controller:(.+)$/.exec(scope);
  return m && m[1] !== 'global' ? m[1] : undefined;
}

/** `controller:<project id>` → `controller:<slug>`; every other scope unchanged. */
export function scopeLabel(scope: string, slugs: Slugs): string {
  const id = scopeProject(scope);
  return id ? `controller:${slugs.get(id) ?? id}` : scope;
}

/**
 * Task ULIDs → keys (`SHO-1`) for text output, one `getTask` per id (lists that link tasks are short); ids stay on
 * `--json` or when a task is not visible.
 */
export async function taskKeys(ctx: Context, ids: readonly string[]): Promise<string[]> {
  if (ctx.json) return [...ids];
  return Promise.all(
    ids.map((id) =>
      ctx
        .call('getTask', { params: { id } })
        .then((t) => t.key)
        .catch(() => id),
    ),
  );
}
