// Pinned projects (SPEC §17.39, task 539; CLI task VM-40): `vibem project pins|pin|unpin` over GET/PATCH /preferences
// — the same ordered list the sidebar shows on every device.
import type { OwnerPreferences, Project } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import type { Context as CommandContext } from '../context.js';

/** The list with `id` placed at 1-based `at` (default: the end; an already pinned project moves). */
export function placePin(list: readonly string[], id: string, at?: number): string[] {
  const rest = list.filter((x) => x !== id);
  const index = at === undefined ? rest.length : Math.min(Math.max(at - 1, 0), rest.length);
  return [...rest.slice(0, index), id, ...rest.slice(index)];
}

export function pinLines(
  prefs: OwnerPreferences,
  projects: readonly Pick<Project, 'id' | 'slug' | 'name'>[],
): string[] {
  if (prefs.pinned_projects.length === 0) return ['no pinned projects'];
  const byId = new Map(projects.map((p) => [p.id, p]));
  return prefs.pinned_projects.map((id, i) => {
    const p = byId.get(id);
    return `${String(i + 1).padStart(2)}  ${p ? `${p.slug.padEnd(20)} ${p.name}` : id}`;
  });
}

async function projectsOf(ctx: CommandContext): Promise<Project[]> {
  return (await ctx.call('listProjects', { query: { limit: 200 } })).items;
}

async function resolve(ctx: CommandContext): Promise<Project> {
  return ctx.call('getProject', { params: { id: ctx.arg('project') as string } });
}

async function save(ctx: CommandContext, list: string[]): Promise<void> {
  const prefs = await ctx.call('patchPreferences', { body: { pinned_projects: list } });
  const projects = await projectsOf(ctx);
  ctx.print(prefs, () => pinLines(prefs, projects));
}

export const projectPinCommands: readonly Command[] = [
  {
    path: ['project', 'pins'],
    summary: 'the projects pinned to the top of the sidebar, in order (owner)',
    async run(ctx) {
      const prefs = await ctx.call('getPreferences', {});
      const projects = await projectsOf(ctx);
      ctx.print(prefs, () => pinLines(prefs, projects));
    },
  },
  {
    path: ['project', 'pin'],
    summary: 'pin a project to the sidebar (at the end, or --at <n>; a pinned project moves there) (owner)',
    args: [{ name: 'project', required: true }],
    options: { at: { type: 'string', value: '<n>', description: 'position in the list, 1 = top' } },
    async run(ctx) {
      const raw = ctx.str('at');
      const at = raw === undefined ? undefined : Number(raw);
      if (at !== undefined && (!Number.isInteger(at) || at < 1)) throw new UsageError('--at needs a position ≥ 1');
      const project = await resolve(ctx);
      const current = (await ctx.call('getPreferences', {})).pinned_projects;
      if (at === undefined && current.includes(project.id)) {
        ctx.print({ pinned_projects: current }, () => [
          `${project.slug} is already pinned (#${current.indexOf(project.id) + 1}); --at <n> moves it`,
        ]);
        return;
      }
      await save(ctx, placePin(current, project.id, at));
    },
  },
  {
    path: ['project', 'unpin'],
    summary: 'unpin a project from the sidebar (owner)',
    args: [{ name: 'project', required: true }],
    async run(ctx) {
      const project = await resolve(ctx);
      const current = (await ctx.call('getPreferences', {})).pinned_projects;
      if (!current.includes(project.id)) {
        ctx.print({ pinned_projects: current }, () => [`${project.slug} is not pinned`]);
        return;
      }
      await save(
        ctx,
        current.filter((id) => id !== project.id),
      );
    },
  },
];
