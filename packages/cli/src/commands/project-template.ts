// Project templates (SPEC §17.14, API.md "Projects"; task VM-777): `vibem template ls|show|save|rm`; projects are
// created from one with `vibem project new <name> --template <t>`.
import type { ProjectTemplate, TemplateFile } from '@vibem/shared';
import { TEMPLATE_WORKSPACE_FILES } from '@vibem/shared/light';
import { UsageError, type Command } from '../command.js';

export function templateSummary(t: ProjectTemplate): string {
  const b = t.bundle;
  const parts = [
    b.files.length ? `${b.files.length} files` : '',
    b.repos.length ? `repos ${b.repos.map((r) => r.name).join(', ')}` : '',
    Object.keys(b.config).length ? `settings ${Object.keys(b.config).join(', ')}` : '',
    b.milestones.length ? `${b.milestones.length} milestones` : '',
    b.automations.length ? `${b.automations.length} automations` : '',
    b.environments.length ? `${b.environments.length} environments` : '',
    b.skills.length ? `${b.skills.length} skills` : '',
    b.prompts.length ? `${b.prompts.length} prompts` : '',
  ].filter(Boolean);
  return parts.join(' · ') || 'workspace basics only';
}

export function templateLines(t: ProjectTemplate): string[] {
  const b = t.bundle;
  return [
    `${t.name} — ${t.title}${t.builtin ? ' (built-in)' : ''}`,
    ...(t.description ? [t.description] : []),
    ...(b.files.length ? [`files: ${b.files.map((f) => f.path).join(', ')}`] : []),
    ...(b.repos.length ? [`repos: ${b.repos.map((r) => `${r.name} (${r.role})`).join(', ')}`] : []),
    ...(Object.keys(b.config).length ? [`settings: ${JSON.stringify(b.config)}`] : []),
    ...b.milestones.map((m) => `milestone: ${m.title}${m.acceptance.length ? ` — ${m.acceptance.join('; ')}` : ''}`),
    ...b.environments.map((e) => `environment: ${e.name}${e.url ? ` ${e.url}` : ''}`),
    ...b.automations.map((a) => `automation: ${a.name} (${a.when.events.join(', ')} → ${a.then.kind})`),
    ...(b.skills.length ? [`skills: ${b.skills.length}`] : []),
    ...(b.prompts.length ? [`prompts: ${b.prompts.map((p) => p.name).join(', ')}`] : []),
    ...(t.created_by ? [`saved by ${t.created_by} at ${t.updated_at ?? t.created_at ?? '?'}`] : []),
  ];
}

export const projectTemplateCommands: readonly Command[] = [
  {
    path: ['template', 'ls'],
    summary: 'project templates (SPEC §17.14): built-ins and the ones saved from projects',
    async run(ctx) {
      const page = await ctx.call('listTemplates', { query: { limit: 200 } });
      ctx.print(page.items, () =>
        page.items.map(
          (t) => `${t.name.padEnd(14)} ${t.builtin ? 'built-in' : 'custom  '}  ${t.title} — ${templateSummary(t)}`,
        ),
      );
    },
  },
  {
    path: ['template', 'show'],
    summary: 'one project template: files, repos, settings, milestones, environments, automations, skills, prompts',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const t = await ctx.call('getTemplate', { params: { name: ctx.arg('name') as string } });
      ctx.print(t, () => templateLines(t));
    },
  },
  {
    path: ['template', 'save'],
    summary:
      "save a project as a template: its settings, milestones, automations, environments, skills and prompts; workspace files from --from <checkout> or the project's workspace repo (owner)",
    args: [
      { name: 'project', required: true },
      { name: 'name', required: true },
    ],
    options: {
      title: { type: 'string', value: '<title>', description: 'shown name (default: the project name)' },
      description: { type: 'string', short: 'd', value: '<text>', description: 'what the template is for' },
      from: {
        type: 'string',
        value: '<dir>',
        description: `local checkout of the workspace repo to read ${TEMPLATE_WORKSPACE_FILES.join(', ')} from`,
      },
      replace: { type: 'boolean', description: 'overwrite a custom template of that name' },
    },
    async run(ctx) {
      let files: TemplateFile[] | undefined;
      const from = ctx.str('from');
      if (from) {
        files = [];
        for (const path of TEMPLATE_WORKSPACE_FILES) {
          const content = await ctx.io.readFile(`${from.replace(/\/+$/, '')}/${path}`).catch(() => undefined);
          if (content !== undefined) files.push({ path, content });
        }
        if (files.length === 0) throw new UsageError(`no workspace files found under ${from}`, ctx.command);
      }
      const t = await ctx.call('saveProjectTemplate', {
        params: { id: ctx.arg('project') as string },
        body: {
          name: ctx.arg('name') as string,
          ...(ctx.str('title') ? { title: ctx.str('title') } : {}),
          ...(ctx.str('description') ? { description: ctx.str('description') } : {}),
          ...(files ? { files } : {}),
          ...(ctx.flag('replace') ? { replace: true } : {}),
        },
      });
      ctx.print(t, () => [`saved template ${t.name}: ${templateSummary(t)}`]);
    },
  },
  {
    path: ['template', 'rm'],
    summary: 'remove a custom project template (owner)',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const res = await ctx.call('deleteTemplate', { params: { name } });
      ctx.print(res, () => [`removed template ${name}`]);
    },
  },
];
