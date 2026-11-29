// Runbooks and schedules addressed by name (task 473): agents use the names `ls` prints. A ULID is used as is; a name
// is looked up in the project (`-p` / $VIBEM_PROJECT; names are unique per project).
import { UsageError } from '../command.js';
import type { Context } from '../context.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

export async function idOrName(ctx: Context, kind: 'runbook' | 'schedule'): Promise<string> {
  const ref = ctx.arg('id') as string;
  if (ULID.test(ref)) return ref.toUpperCase();
  const project = ctx.str('project') ?? ctx.settings.project;
  if (!project) {
    throw new UsageError(`${ref} is not a ${kind} id; to use a name, give the project with -p <slug>`, ctx.command);
  }
  const items =
    kind === 'runbook'
      ? (
          (await ctx.call('listRunbooks', { params: { id: project }, query: { limit: 500 } as never })) as {
            items: { id: string; name: string }[];
          }
        ).items
      : (
          (await ctx.call('listSchedules', { query: { project, limit: 500 } as never })) as {
            items: { id: string; name: string }[];
          }
        ).items;
  let hit = items.find((i) => i.name === ref) ?? items.find((i) => i.name.toLowerCase() === ref.toLowerCase());
  if (!hit) {
    const id = await renamedFrom(ctx, project, kind, ref);
    hit = items.find((i) => i.id === id);
    if (hit) ctx.renamedHint(kind, ref, hit.name);
  }
  if (!hit) {
    throw new UsageError(
      `${kind} ${ref} not found in ${project} (use the id or name from \`vibem ${kind} ls\`)`,
      ctx.command,
    );
  }
  return hit.id;
}

/**
 * The id of the project's `kind` that was renamed from `name` (task VM-103): the newest `<kind>.renamed` event from it
 * (`data.<kind>_id`). Undefined when there is none or the activity log is not readable with this token.
 */
export async function renamedFrom(
  ctx: Context,
  project: string,
  kind: 'runbook' | 'schedule' | 'environment',
  name: string,
): Promise<string | undefined> {
  try {
    const page = (await ctx.call('listActivity', {
      query: { project, type: `${kind}.renamed`, limit: 200 } as never,
    })) as { items: { data?: Record<string, unknown> }[] };
    const id = page.items.find((e) => e.data?.from === name)?.data?.[`${kind}_id`];
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}
