// Skills library (SPEC §13.2, API.md "Skills"; task 145): vibem skill ls|show|add|edit|rm|enable|disable.
import type { ProjectSkill, RunMode, Skill } from '@vibem/shared';
import { UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { detail, line } from '../output.js';
import { projectOpt } from './inbox.js';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
/** Session modes (shared RUN_MODES; not imported at runtime: the CLI bundle stays free of zod, task 227). */
const RUN_MODES = ['dev', 'test', 'merge', 'controller', 'chat'] as const satisfies readonly RunMode[];

const fileOpt = {
  type: 'string',
  multiple: true,
  value: '<path=@local>',
  description: 'an extra file of the skill, e.g. scripts/check.sh=@./check.sh (repeatable)',
} as const;

const modesOpt = {
  type: 'string',
  short: 'm',
  value: '<modes>',
  description: `session modes, comma-separated: ${RUN_MODES.join(', ')}`,
} as const;

const scopeLabel = (s: Pick<Skill, 'scope' | 'overrides_builtin'>) =>
  s.scope === 'builtin' ? 'built-in' : s.overrides_builtin ? `${s.scope} (overrides built-in)` : s.scope;

/** `SKILL.md` from a file (`-` = stdin). */
async function readContent(ctx: Context, src: string): Promise<string> {
  return src === '-' ? ctx.io.readStdin() : ctx.io.readFile(src.replace(/^@/, ''));
}

async function readFiles(ctx: Context): Promise<Record<string, string> | undefined> {
  const specs = ctx.strs('file');
  if (specs.length === 0) return undefined;
  const files: Record<string, string> = {};
  for (const spec of specs) {
    const eq = spec.indexOf('=@');
    if (eq <= 0) throw new UsageError(`--file ${spec}: expected <path in the skill>=@<local file>`, ctx.command);
    files[spec.slice(0, eq)] = await ctx.io.readFile(spec.slice(eq + 2));
  }
  return files;
}

/** A skill by id, or by name as the project (or, without one, the global scope) resolves it. */
async function skillByRef(ctx: Context, ref: string): Promise<Skill> {
  if (ULID.test(ref) || ref.startsWith('builtin:')) return ctx.call('getSkill', { params: { id: ref } });
  const project = ctx.str('project') ?? ctx.settings.project;
  if (project) {
    const page = await ctx.call('listProjectSkills', { params: { id: project }, query: { limit: 500 } as never });
    const hit = page.items.find((s) => s.name === ref);
    if (hit) return hit;
  } else {
    const page = await ctx.call('listSkills', { query: { limit: 500 } as never });
    const named = page.items.filter((s) => s.name === ref);
    const hit = named.find((s) => s.scope === 'global') ?? named.find((s) => s.scope === 'builtin');
    if (hit) return hit;
  }
  // A former name (task VM-104): the newest `skill.renamed` from it names the skill's id.
  const id = await renamedSkill(ctx, ref);
  if (id) {
    const skill = await ctx.call('getSkill', { params: { id } }).catch(() => undefined);
    if (skill) {
      ctx.renamedHint('skill', ref, skill.name);
      return skill;
    }
  }
  throw new UsageError(`no skill ${ref}${project ? ` in project ${project}` : ''} (vibem skill ls)`, ctx.command);
}

async function renamedSkill(ctx: Context, name: string): Promise<string | undefined> {
  try {
    const page = (await ctx.call('listActivity', { query: { type: 'skill.renamed', limit: 200 } as never })) as {
      items: { data?: Record<string, unknown> }[];
    };
    const id = page.items.find((e) => e.data?.from === name)?.data?.id;
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** A custom skill to change: by name it is the project's own (with -p) or the global one. */
async function customByRef(ctx: Context, ref: string): Promise<Skill> {
  const skill = await skillByRef(ctx, ref);
  if (skill.scope === 'builtin') {
    throw new UsageError(
      `${skill.name} is built-in and read-only: \`vibem skill add\` a SKILL.md with the same name to override it`,
      ctx.command,
    );
  }
  const project = ctx.str('project') ?? ctx.settings.project;
  if (!ULID.test(ref) && project && skill.scope !== 'project') {
    throw new UsageError(
      `${ref} is a ${skill.scope} skill; change it without --project / $VIBEM_PROJECT (or add a project override)`,
      ctx.command,
    );
  }
  return skill;
}

function modesOf(ctx: Context): (typeof RUN_MODES)[number][] {
  const raw = ctx.str('mode');
  if (!raw) throw new UsageError('--mode is required (e.g. --mode dev,test)', ctx.command);
  const modes = raw.split(',').map((m) => m.trim());
  const bad = modes.filter((m) => !(RUN_MODES as readonly string[]).includes(m));
  if (bad.length) throw new UsageError(`unknown mode ${bad.join(', ')}: ${RUN_MODES.join(' | ')}`, ctx.command);
  return modes as (typeof RUN_MODES)[number][];
}

/** Adds or removes a skill in `skills.<mode>` of the project (or the global layer with --global). */
async function toggle(ctx: Context, on: boolean): Promise<void> {
  const name = ctx.arg('name') as string;
  const modes = modesOf(ctx);
  const global = ctx.flag('global');
  const doc = global
    ? await ctx.call('getConfig', { query: { effective: 'true' } as never })
    : await ctx.call('getProjectConfig', { params: { id: ctx.project() }, query: { effective: 'true' } as never });
  const effective = (doc.effective?.skills ?? {}) as Record<string, string[]>;
  const patch: Record<string, string[]> = {};
  for (const mode of modes) {
    const now = effective[mode] ?? [];
    patch[mode] = on ? [...new Set([...now, name])] : now.filter((n) => n !== name);
  }
  const body = { skills: patch };
  const res = global
    ? await ctx.call('patchConfig', { body })
    : await ctx.call('patchProjectConfig', { params: { id: ctx.project() }, body });
  ctx.print(res, () => [
    `${name} ${on ? 'enabled' : 'disabled'} for ${modes.join(', ')} (${res.layer} config v${res.version})`,
  ]);
}

export const skillCommands: Command[] = [
  {
    path: ['skill', 'ls'],
    summary: 'list skills: built-in, global and (with -p) the project view with modes and context cost',
    list: true,
    options: {
      project: projectOpt,
      scope: { type: 'string', value: '<scope>', description: 'builtin | global | project' },
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.settings.project;
      const scope = ctx.str('scope');
      // List filters go in `filter[<field>]` (API.md list conventions).
      const withScope = (query: unknown) => {
        const q = (query ?? {}) as { filter?: Record<string, unknown> };
        return (scope ? { ...q, filter: { ...q.filter, scope } } : q) as never;
      };
      if (project) {
        await ctx.list(
          (query) =>
            ctx.call('listProjectSkills', {
              params: { id: project },
              query: withScope(query),
            }),
          (s: ProjectSkill) =>
            line(
              s.name,
              scopeLabel(s),
              s.modes.length ? s.modes.join(',') : 'off',
              `~${s.tokens_always} tok`,
              s.description.length > 80 ? `${s.description.slice(0, 79)}…` : s.description,
            ),
        );
        return;
      }
      await ctx.list(
        (query) => ctx.call('listSkills', { query: withScope(query) }),
        (s: Skill) =>
          line(
            s.name,
            scopeLabel(s),
            s.id,
            s.description.length > 80 ? `${s.description.slice(0, 79)}…` : s.description,
          ),
      );
    },
  },
  {
    path: ['skill', 'show'],
    summary: 'show a skill (name as -p resolves it, or id / builtin:<name>) with its SKILL.md',
    args: [{ name: 'skill', required: true }],
    options: { project: projectOpt },
    async run(ctx) {
      const s = await skillByRef(ctx, ctx.arg('skill') as string);
      ctx.print(s, () => [
        ...detail([
          ['id', s.id],
          ['name', s.name],
          ['scope', scopeLabel(s)],
          ['version', String(s.version)],
          ['hash', s.hash],
          ['files', Object.keys(s.files).join(', ') || '—'],
          ['description', s.description],
        ]),
        '',
        ...s.content.replace(/\n$/, '').split('\n'),
      ]);
    },
  },
  {
    path: ['skill', 'add'],
    summary: 'add a custom skill from a SKILL.md (- = stdin); global, or the project with -p; same name = override',
    args: [{ name: 'file', required: true }],
    write: 'unversioned',
    options: { project: projectOpt, file: fileOpt },
    async run(ctx) {
      const content = await readContent(ctx, ctx.arg('file') as string);
      const files = await readFiles(ctx);
      const project = ctx.str('project');
      const s = await ctx.call('createSkill', {
        body: { content, ...(files ? { files } : {}), ...(project ? { project } : {}) },
      });
      ctx.print(s, () => [`added ${scopeLabel(s)} skill ${s.name} (${s.id})`]);
    },
  },
  {
    path: ['skill', 'edit'],
    summary: 'replace a custom skill’s SKILL.md (and with --file its extra files); a new version',
    args: [
      { name: 'skill', required: true },
      { name: 'file', required: true },
    ],
    write: true,
    options: { project: projectOpt, file: fileOpt },
    async run(ctx) {
      const skill = await customByRef(ctx, ctx.arg('skill') as string);
      const content = await readContent(ctx, ctx.arg('file') as string);
      const files = await readFiles(ctx);
      const s = await ctx.call('patchSkill', {
        params: { id: skill.id },
        body: { content, ...(files ? { files } : {}) },
      });
      ctx.print(s, () => [`${s.name}: version ${s.version}`]);
    },
  },
  {
    path: ['skill', 'rename'],
    summary: 'rename a custom skill (its SKILL.md name; config skills lists follow, the old name keeps resolving)',
    args: [
      { name: 'skill', required: true },
      { name: 'new-name', required: true },
    ],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const skill = await customByRef(ctx, ctx.arg('skill') as string);
      const s = await ctx.call('patchSkill', {
        params: { id: skill.id },
        body: { name: ctx.arg('new-name') as string },
      });
      ctx.print(s, () => [`renamed ${scopeLabel(s)} skill ${skill.name} → ${s.name} (version ${s.version})`]);
    },
  },
  {
    path: ['skill', 'rm'],
    summary: 'remove a custom skill (an overridden built-in applies again)',
    args: [{ name: 'skill', required: true }],
    write: true,
    options: { project: projectOpt },
    async run(ctx) {
      const skill = await customByRef(ctx, ctx.arg('skill') as string);
      const r = await ctx.call('deleteSkill', { params: { id: skill.id } });
      ctx.print(r, () => [`removed ${scopeLabel(skill)} skill ${skill.name}`]);
    },
  },
  {
    path: ['skill', 'enable'],
    summary: 'enable a skill for session modes (config skills.<mode>) of the project, or --global',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      project: projectOpt,
      mode: modesOpt,
      global: { type: 'boolean', description: 'the global layer instead of a project' },
    },
    run: (ctx) => toggle(ctx, true),
  },
  {
    path: ['skill', 'disable'],
    summary: 'disable a skill for session modes of the project, or --global',
    args: [{ name: 'name', required: true }],
    write: true,
    options: {
      project: projectOpt,
      mode: modesOpt,
      global: { type: 'boolean', description: 'the global layer instead of a project' },
    },
    run: (ctx) => toggle(ctx, false),
  },
];
