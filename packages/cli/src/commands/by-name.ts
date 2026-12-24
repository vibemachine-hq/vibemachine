// Runbooks and schedules addressed by name (task 473): agents use the names `ls` prints. A ULID is used as is; a name
// is looked up in the project (`-p` / $VIBEM_PROJECT; names are unique per project). Schedules can also be global
// (names unique among them): found without a project, and with one when the project has none of that name (VM-2501).
import { UsageError } from '../command.js';
import type { Context } from '../context.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

type Named = { id: string; name: string; project_id?: string | null };

const byName = (items: Named[], ref: string): Named | undefined =>
  items.find((i) => i.name === ref) ?? items.find((i) => i.name.toLowerCase() === ref.toLowerCase());

export async function idOrName(ctx: Context, kind: 'runbook' | 'schedule'): Promise<string> {
  const ref = ctx.arg('id') as string;
  if (ULID.test(ref)) return ref.toUpperCase();
  const project = ctx.str('project') ?? ctx.settings.project;
  const own = project ? await listNamed(ctx, kind, project) : [];
  const current = byName(own, ref);
  if (current) return current.id;
  const global = kind === 'schedule' ? await globalSchedules(ctx) : [];
  // A name in use wins over a former one, also when the former one is the project's.
  const inUse = byName(global, ref);
  if (inUse) return inUse.id;
  for (const [items, scope] of [
    [own, project],
    [global, null],
  ] as const) {
    if (items.length === 0 || scope === undefined) continue;
    const id = await renamedFrom(ctx, scope, kind, ref);
    const hit = items.find((i) => i.id === id);
    if (hit) {
      ctx.renamedHint(kind, ref, hit.name);
      return hit.id;
    }
  }
  if (!project) {
    throw new UsageError(
      kind === 'schedule'
        ? `${ref} is not a schedule id or the name of a global schedule; to use the name of a project's schedule, give the project with -p <slug>`
        : `${ref} is not a ${kind} id; to use a name, give the project with -p <slug>`,
      ctx.command,
    );
  }
  throw new UsageError(
    `${kind} ${ref} not found in ${project} (use the id or name from \`vibem ${kind} ls\`)`,
    ctx.command,
  );
}

async function listNamed(ctx: Context, kind: 'runbook' | 'schedule', project: string): Promise<Named[]> {
  const page =
    kind === 'runbook'
      ? await ctx.call('listRunbooks', { params: { id: project }, query: { limit: 500 } as never })
      : await ctx.call('listSchedules', { query: { project, limit: 500 } as never });
  return (page as { items: Named[] }).items;
}

/** The global schedules; the API has no filter for them, so every page is read. */
async function globalSchedules(ctx: Context): Promise<Named[]> {
  const found: Named[] = [];
  let cursor: string | null = null;
  do {
    const page = (await ctx.call('listSchedules', {
      query: { limit: 500, ...(cursor ? { cursor } : {}) } as never,
    })) as { items: Named[]; next_cursor: string | null };
    found.push(...page.items.filter((s) => s.project_id === null));
    cursor = page.next_cursor;
  } while (cursor);
  return found;
}

/**
 * The id of the project's `kind` that was renamed from `name` (task VM-103): the newest `<kind>.renamed` event from it
 * (`data.<kind>_id`); `project` null: of the global ones. Undefined when there is none or the activity log is not
 * readable with this token.
 */
export async function renamedFrom(
  ctx: Context,
  project: string | null,
  kind: 'runbook' | 'schedule',
  name: string,
): Promise<string | undefined> {
  try {
    const page = (await ctx.call('listActivity', {
      query: { ...(project ? { project } : {}), type: `${kind}.renamed`, limit: 200 } as never,
    })) as { items: { project_id?: string | null; data?: Record<string, unknown> }[] };
    const id = page.items.find((e) => (project !== null || !e.project_id) && e.data?.from === name)?.data?.[
      `${kind}_id`
    ];
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}
