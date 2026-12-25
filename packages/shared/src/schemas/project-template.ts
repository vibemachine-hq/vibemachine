import { z } from 'zod';
import { BodyText, NameText, NonEmptyString, Timestamp, TitleText, Version } from './common.js';
import { ProjectYamlAutomation } from './config-sync.js';
import { PromptName } from './prompt.js';
import { named } from './registry.js';
import { SKILL_MAX_BYTES, SkillFiles } from './skill.js';

/**
 * Project templates (SPEC §17.14, task VM-777): a template is a bundle a new project starts from — workspace files
 * (`.vibemachine/rules.md`, `.vibemachine/Dockerfile`, `.vibemachine/setup.sh`, …), the repos layout, config overrides
 * (prompt-builder options, MCP/skills selection, …), automations, project skills, prompts and starter
 * milestones. Built-ins ship with the master (`generic` is the default); custom templates are saved from a project.
 * Sections use the shapes of `.vibemachine/project.yaml` (config as code, task VM-24). Secret values never: settings
 * hold secret names, other fields `{{secret:NAME}}` references.
 */
export const BUILTIN_TEMPLATES = ['generic', 'node-ts', 'python-uv', 'rust', 'android', 'docs-only'] as const;
export const DEFAULT_TEMPLATE = 'generic';
/** The name projects were created with before templates (task 15); means `generic`. */
export const LEGACY_DEFAULT_TEMPLATE = 'default';

export const TemplateName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,39}$/, 'lower-case letters, digits and "-", starting with a letter (at most 40)');

/** Workspace files a template writes; a safe relative path (no `..`, no `.git`). */
export const TemplateFile = z
  .object({
    path: z
      .string()
      .min(1)
      .max(300)
      .refine(
        (p) => !p.startsWith('/') && !p.split('/').some((s) => s === '' || s === '.' || s === '..' || s === '.git'),
        {
          message: 'a relative path without "..", "." or ".git" segments',
        },
      ),
    content: z.string().max(100_000),
  })
  .strict();
export type TemplateFile = z.infer<typeof TemplateFile>;

/** Extra repos of the layout (the workspace repo always exists). */
export const TemplateRepo = z
  .object({
    name: NonEmptyString.max(64),
    role: z.enum(['code', 'reference']).default('code'),
    path: NonEmptyString.max(255).optional(),
  })
  .strict();

export const TemplateMilestone = z
  .object({ title: TitleText, acceptance: z.array(BodyText).max(50).default([]) })
  .strict();

export const TemplateSkill = z
  .object({ content: z.string().min(1).max(SKILL_MAX_BYTES), files: SkillFiles.optional() })
  .strict();

export const TemplatePrompt = z.object({ name: PromptName, body: BodyText }).strict();

export const ProjectTemplateBundle = named(
  'ProjectTemplateBundle',
  z
    .object({
      files: z.array(TemplateFile).max(50).default([]),
      repos: z.array(TemplateRepo).max(10).default([]),
      config: z.record(z.string(), z.unknown()).default({}),
      automations: z.array(ProjectYamlAutomation).max(100).default([]),
      /** Removed with environments (VM-991): only an empty list is accepted (old bundles carry `[]`). */
      environments: z
        .array(z.unknown())
        .max(0, 'environments were removed (VM-991): add pipelines to the project instead')
        .optional(),
      milestones: z.array(TemplateMilestone).max(50).default([]),
      skills: z.array(TemplateSkill).max(30).default([]),
      prompts: z.array(TemplatePrompt).max(30).default([]),
    })
    .strict(),
);
export type ProjectTemplateBundle = z.infer<typeof ProjectTemplateBundle>;
export type ProjectTemplateBundleInput = z.input<typeof ProjectTemplateBundle>;

/**
 * A built-in template's sample task (VM-1657, guided first run): a small first task a new project may start with
 * (`ProjectCreate.sample_task`), so the first run has something real to do.
 */
export const TemplateSampleTask = z.object({
  title: TitleText,
  description: BodyText,
  acceptance: z.array(BodyText).max(10),
});
export type TemplateSampleTask = z.infer<typeof TemplateSampleTask>;

export const ProjectTemplate = named(
  'ProjectTemplate',
  z.object({
    name: TemplateName,
    title: NameText,
    description: z.string(),
    /** Ships with the master (read-only); false = saved by the owner. */
    builtin: z.boolean(),
    /** The built-in's sample task (VM-1657); null for custom templates. */
    sample_task: TemplateSampleTask.nullable().optional(),
    bundle: ProjectTemplateBundle,
    /** For `If-Match` on `PATCH /templates/:name` (VM-2843); null for built-ins, which cannot be changed. */
    version: Version.nullable(),
    created_by: z.string().nullable(),
    created_at: Timestamp.nullable(),
    updated_at: Timestamp.nullable(),
  }),
);
export type ProjectTemplate = z.infer<typeof ProjectTemplate>;

export const TemplateParams = z.object({ name: TemplateName });

/** `POST /templates`: a custom template from a bundle (`replace` overwrites a custom one of that name). */
export const ProjectTemplateCreate = named(
  'ProjectTemplateCreate',
  z.object({
    name: TemplateName,
    title: NameText.optional(),
    description: BodyText.optional(),
    bundle: ProjectTemplateBundle,
    replace: z.boolean().optional(),
  }),
);
export type ProjectTemplateCreate = z.input<typeof ProjectTemplateCreate>;

/** `PATCH /templates/:name` (VM-2843): a custom template's title, description or whole bundle; the name stays. */
export const ProjectTemplatePatch = named(
  'ProjectTemplatePatch',
  z
    .object({
      title: NameText.optional(),
      description: BodyText.optional(),
      bundle: ProjectTemplateBundle.optional(),
    })
    .strict(),
);
export type ProjectTemplatePatch = z.input<typeof ProjectTemplatePatch>;

/**
 * `POST /projects/:id/template` (save as template): config, milestones, automations, project skills and
 * prompts come from the project; workspace files from `files` (the CLI reads them from a local checkout), else the
 * master reads the standard ones from the workspace repo.
 */
export const ProjectTemplateSave = named(
  'ProjectTemplateSave',
  z.object({
    name: TemplateName,
    title: NameText.optional(),
    description: BodyText.optional(),
    files: z.array(TemplateFile).max(50).optional(),
    /** Files on top of those (VM-2843); one with the path of a workspace file replaces it. */
    add_files: z.array(TemplateFile).max(50).optional(),
    replace: z.boolean().optional(),
  }),
);
export type ProjectTemplateSave = z.input<typeof ProjectTemplateSave>;

export { TEMPLATE_WORKSPACE_FILES } from './template-files.js';
