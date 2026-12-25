/**
 * Project templates (SPEC §17.14, task VM-777): the built-ins of `template-builtins.ts` and custom templates saved by
 * the owner (table `project_templates`). `ProjectService.create` asks this service for a template's workspace files
 * and repos layout, and has it apply the rest (skills, prompts, config, milestones, automations) to the
 * new project. A template is the owner's own, so it is applied with the owner's rights; a failing part is skipped
 * with a note (`project.template_applied`), the project stays.
 */
import { eq } from 'drizzle-orm';
import {
  BUILTIN_TEMPLATES,
  DEFAULT_TEMPLATE,
  LEGACY_DEFAULT_TEMPLATE,
  MASTER_ONLY_REASON,
  ProjectTemplateBundle,
  TEMPLATE_WORKSPACE_FILES,
  migrateConfigLayer,
  storedAsPatch,
  withoutMasterOnly,
  type JsonObject,
  type Project,
  type ProjectTemplate,
  type ProjectTemplateCreate,
  type ProjectTemplatePatch,
  type ProjectTemplateSave,
  type SeedFile,
  type TemplateFile,
} from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import * as t from '../db/schema.js';
import { dangerDroppedNote, withoutDangerKeys } from '../auth/presets.js';
import { HttpError, checkVersion } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { GitProvider } from '../git/provider.js';
import { providerRepoName } from '../git/protect.js';
import { splitRuleExtras } from '../prompts/rules-migration.js';
import { configProblems, projectSections } from './config-sync.js';
import { BUILTIN_TEMPLATE_LIST } from './template-builtins.js';
import { templateFiles, type TemplateContext } from './template.js';

type Bundle = ProjectTemplateBundle;

/** Settings a saved template never copies: danger switches, machine access, root setup and the sync switch. */
const NOT_COPIED = ['controllers', 'full_access', 'test_machines', 'host_root_setup', 'config_sync'] as const;

export interface TemplateServiceDeps {
  db: Pick<MasterDatabase, 'db' | 'repos'>;
  events?: Pick<EventBus, 'publish'>;
  now?: () => string;
  /** Workspace files of a project for save-as-template when the caller sends none (`ProjectGit.forProject`). */
  gitFor?: (projectId: string) => Pick<GitProvider, 'getRepo' | 'readFile'>;
  /** The vault's redactor: registered secret values never get into a saved template. */
  redactor?: { redactValues<T>(input: T): T };
}

/** The services a template's entities are created through (set once they exist, see `app.ts`). */
export interface TemplateAppliers {
  config: {
    patchProject(
      project: Project,
      patch: JsonObject,
      actor: string,
      ifMatch?: number[],
      view?: object,
      writer?: { owner: boolean },
    ): unknown;
  };
  milestones: { create(project: Project, input: never, actor: string): unknown };
  automations: { create(body: never, actor: string): unknown };
  skills?: { create(body: never, grant: null, actor: string): unknown };
  prompts?: { put(projectId: string, name: string, input: never, who: never): unknown };
  /** Files a template's sample task (VM-1657). */
  tasks?: { create(projectId: string, input: never, who: never): unknown };
}

const isBuiltin = (name: string): boolean => (BUILTIN_TEMPLATES as readonly string[]).includes(name);

export class TemplateService {
  private appliers: TemplateAppliers | undefined;

  constructor(private readonly deps: TemplateServiceDeps) {}

  private now(): string {
    return (this.deps.now ?? (() => new Date().toISOString()))();
  }

  /** The services that create a template's entities (they are built after the project service). */
  useAppliers(appliers: TemplateAppliers): void {
    this.appliers = appliers;
  }

  // ── Read ───────────────────────────────────────────────────────────────────────────────────────────────────────

  list(): ProjectTemplate[] {
    const custom = this.deps.db.db
      .select()
      .from(t.projectTemplates)
      .all()
      .sort((a, b) => a.name.localeCompare(b.name));
    return [...BUILTIN_TEMPLATE_LIST.map((b) => this.builtin(b.name)!), ...custom.map((r) => this.view(r))];
  }

  get(name: string): ProjectTemplate {
    const found = this.find(name);
    if (!found) throw HttpError.notFound(`template ${name} not found`);
    return found;
  }

  private find(name: string): ProjectTemplate | undefined {
    const key = name === LEGACY_DEFAULT_TEMPLATE ? DEFAULT_TEMPLATE : name;
    if (isBuiltin(key)) return this.builtin(key);
    const row = this.deps.db.db.select().from(t.projectTemplates).where(eq(t.projectTemplates.name, key)).get();
    return row ? this.view(row) : undefined;
  }

  private builtin(name: string): ProjectTemplate | undefined {
    const b = BUILTIN_TEMPLATE_LIST.find((x) => x.name === name);
    if (!b) return undefined;
    return {
      name: b.name,
      title: b.title,
      description: b.description,
      builtin: true,
      sample_task: b.sample_task ?? null,
      bundle: ProjectTemplateBundle.parse(b.bundle),
      version: null,
      created_by: null,
      created_at: null,
      updated_at: null,
    };
  }

  private view(row: typeof t.projectTemplates.$inferSelect): ProjectTemplate {
    const parsed = ProjectTemplateBundle.safeParse(row.bundle);
    return {
      name: row.name,
      title: row.title,
      description: row.description,
      builtin: false,
      bundle: parsed.success ? parsed.data : ProjectTemplateBundle.parse({}),
      version: row.version,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** The template a project is created from (400 for an unknown name, listing the known ones). */
  resolve(name: string | undefined): ProjectTemplate {
    const found = this.find(name ?? DEFAULT_TEMPLATE);
    if (!found) {
      throw new HttpError(400, 'validation_failed', `unknown template "${(name ?? '').slice(0, 64)}"`, {
        templates: this.list().map((x) => x.name),
      });
    }
    return found;
  }

  /** Workspace files for a new project: the generic files, the template's replacing those with the same path. */
  seedFiles(template: ProjectTemplate, ctx: TemplateContext): SeedFile[] {
    const files = new Map(templateFiles('default', ctx).map((f) => [f.path, f.content]));
    for (const f of template.bundle.files) files.set(f.path, f.content);
    return [...files].map(([path, content]) => ({ path, content }));
  }

  // ── Write ──────────────────────────────────────────────────────────────────────────────────────────────────────

  create(body: ProjectTemplateCreate, actor: string): ProjectTemplate {
    const bundle = ProjectTemplateBundle.parse(body.bundle);
    return this.store(body.name, body.title, body.description, bundle, body.replace ?? false, actor);
  }

  private store(
    name: string,
    title: string | undefined,
    description: string | undefined,
    bundle: Bundle,
    replace: boolean,
    actor: string,
  ): ProjectTemplate {
    if (isBuiltin(name) || name === LEGACY_DEFAULT_TEMPLATE) {
      throw HttpError.conflict(`${name} is a built-in template; choose another name`, { reason: 'builtin' });
    }
    const safe = this.checked(bundle);
    const existing = this.deps.db.db.select().from(t.projectTemplates).where(eq(t.projectTemplates.name, name)).get();
    if (existing && !replace) {
      throw HttpError.conflict(`template ${name} already exists (replace it with replace: true)`, { reason: 'exists' });
    }
    const at = this.now();
    const row = {
      name,
      title: title ?? existing?.title ?? name,
      description: description ?? existing?.description ?? '',
      bundle: safe,
      version: (existing?.version ?? 0) + 1,
      created_by: existing?.created_by ?? actor,
      created_at: existing?.created_at ?? at,
      updated_at: at,
    };
    if (existing) {
      this.deps.db.db.update(t.projectTemplates).set(row).where(eq(t.projectTemplates.name, name)).run();
    } else {
      this.deps.db.db.insert(t.projectTemplates).values(row).run();
    }
    this.deps.events?.publish({
      type: existing ? 'template.updated' : 'template.created',
      actor,
      summary: `project template ${name} ${existing ? 'replaced' : 'saved'}`,
      data: { name, counts: counts(bundle) },
    });
    return this.get(name);
  }

  /** Changes a custom template (VM-2843): what the body leaves out stays; a bundle replaces the whole one. */
  update(name: string, body: ProjectTemplatePatch, actor: string, ifMatch?: number[]): ProjectTemplate {
    if (isBuiltin(name) || name === LEGACY_DEFAULT_TEMPLATE) {
      throw HttpError.conflict(`${name} is a built-in template and cannot be changed; copy it under another name`, {
        reason: 'builtin',
      });
    }
    const row = this.deps.db.db.select().from(t.projectTemplates).where(eq(t.projectTemplates.name, name)).get();
    if (!row) throw HttpError.notFound(`template ${name} not found`);
    checkVersion({ ...this.view(row), version: row.version }, ifMatch);
    const set: Partial<typeof t.projectTemplates.$inferInsert> = { version: row.version + 1, updated_at: this.now() };
    if (body.title !== undefined) set.title = body.title;
    if (body.description !== undefined) set.description = body.description;
    if (body.bundle !== undefined) set.bundle = this.checked(ProjectTemplateBundle.parse(body.bundle));
    this.deps.db.db.update(t.projectTemplates).set(set).where(eq(t.projectTemplates.name, name)).run();
    const now = this.get(name);
    this.deps.events?.publish({
      type: 'template.updated',
      actor,
      summary: `project template ${name} changed`,
      data: { name, counts: counts(now.bundle) },
    });
    return now;
  }

  /** The bundle as it is stored: checked beyond its schema, registered secret values redacted. */
  private checked(bundle: Bundle): Record<string, unknown> {
    checkBundle(bundle);
    const safe = this.deps.redactor ? this.deps.redactor.redactValues(bundle) : bundle;
    return safe as unknown as Record<string, unknown>;
  }

  delete(name: string, actor: string): { ok: true } {
    if (isBuiltin(name) || name === LEGACY_DEFAULT_TEMPLATE) {
      throw HttpError.conflict(`${name} is a built-in template and cannot be removed`, { reason: 'builtin' });
    }
    const gone = this.deps.db.db.delete(t.projectTemplates).where(eq(t.projectTemplates.name, name)).run();
    if (gone.changes === 0) throw HttpError.notFound(`template ${name} not found`);
    this.deps.events?.publish({
      type: 'template.deleted',
      actor,
      summary: `project template ${name} removed`,
      data: { name },
    });
    return { ok: true };
  }

  /** Save as template: the project's entities, workspace files from the body or its workspace repo. */
  async saveFromProject(project: Project, body: ProjectTemplateSave, actor: string): Promise<ProjectTemplate> {
    const { repos } = this.deps.db;
    // The danger presets and the permission keys they wrote first (VM-2026): they read the controllers' old switches.
    const config = { ...withoutDangerKeys((project.config_overrides ?? {}) as JsonObject).doc } as Record<
      string,
      unknown
    >;
    for (const key of NOT_COPIED) delete config[key];
    const kept = withoutMasterOnly(config).layer;
    // The files added by hand go on top (VM-2843): one with the path of a workspace file replaces it.
    const added = body.add_files ?? [];
    const paths = new Set(added.map((f) => f.path));
    const files = [...(body.files ?? (await this.workspaceFiles(project))).filter((f) => !paths.has(f.path)), ...added];
    const bundle = ProjectTemplateBundle.parse({
      files,
      repos: repos.repos
        .list(project.id)
        .filter((r) => r.role !== 'workspace')
        .map((r) => ({
          name: r.name,
          role: r.role === 'reference' ? 'reference' : 'code',
          ...(r.path ? { path: r.path } : {}),
        })),
      config: kept,
      ...projectSections(repos, project.id),
      milestones: repos.milestones
        .list(project.id)
        .sort((a, b) => a.order - b.order)
        .map((m) => ({ title: m.title, acceptance: m.acceptance })),
      skills: repos.skills
        .list({ project_id: project.id })
        .map((s) => ({ content: s.content, ...(Object.keys(s.files ?? {}).length ? { files: s.files } : {}) })),
      prompts: repos.prompts.list(project.id).map((p) => ({ name: p.name, body: p.body })),
    });
    return this.store(
      body.name,
      body.title ?? project.name,
      body.description ?? project.description,
      bundle,
      body.replace ?? false,
      actor,
    );
  }

  private async workspaceFiles(project: Project): Promise<TemplateFile[]> {
    const ws = this.deps.db.repos.repos.list(project.id).find((r) => r.role === 'workspace');
    const git = this.deps.gitFor?.(project.id);
    if (!ws || !git?.readFile) return [];
    const repo = await providerRepoName(git, ws.remote).catch(() => null);
    if (!repo) return [];
    const out: TemplateFile[] = [];
    for (const path of TEMPLATE_WORKSPACE_FILES) {
      const file = await git.readFile({ repo, path, branch: ws.merge_to }).catch(() => null);
      if (file) out.push({ path, content: file.content });
    }
    return out;
  }

  // ── Apply ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Files the template's sample task in a new project (VM-1657), `ready`, as the owner's; false when the template has
   * none or tasks cannot be created here.
   */
  applySample(project: Project, template: ProjectTemplate, actor: string): boolean {
    const sample = template.sample_task;
    const tasks = this.appliers?.tasks;
    if (!sample || !tasks) return false;
    tasks.create(
      project.id,
      {
        title: sample.title,
        description: sample.description,
        acceptance: sample.acceptance,
        type: 'chore',
        status: 'ready',
        labels: ['sample'],
      } as never,
      { kind: 'owner', actor } as never,
    );
    return true;
  }

  /** Creates the template's entities in a new project; returns notes about skipped parts. */
  apply(project: Project, template: ProjectTemplate, actor: string): string[] {
    const a = this.appliers;
    const b = template.bundle;
    const notes: string[] = [];
    const attempt = (what: string, fn: () => unknown) => {
      try {
        fn();
      } catch (err) {
        notes.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (!a) {
      if (counts(b).total > 0) notes.push('template entities skipped: services unavailable');
      return notes;
    }
    // Skills first: the config may select them.
    for (const s of b.skills) {
      if (!a.skills) {
        notes.push('skills skipped: unavailable');
        break;
      }
      attempt('skill', () =>
        a.skills!.create(
          { project: project.id, content: s.content, ...(s.files ? { files: s.files } : {}) } as never,
          null,
          actor,
        ),
      );
    }
    // A template saved before VM-1735 holds its run instructions in the config: they become the project's rules.
    const split = splitRuleExtras(b.config);
    // A template saved before VM-2026 may carry a danger preset: never applied, the rest of its config is (SPEC §17.14).
    const stripped = withoutDangerKeys((split.layer ?? b.config) as JsonObject);
    // The bundle is a stored layer: read as its current form, its nulls ("off", "no limit") kept (VM-2246).
    // Whole-master settings of an older template (VM-2840): a project cannot hold them, the rest applies.
    const own = withoutMasterOnly(migrateConfigLayer(stripped.doc).doc as Record<string, unknown>);
    const config = storedAsPatch(own.layer) as Record<string, unknown>;
    if (own.dropped.length) notes.push(`config: ${own.dropped.join(', ')} skipped (${MASTER_ONLY_REASON})`);
    const dangerNote = dangerDroppedNote(stripped.dropped, 'applied from a template');
    if (dangerNote) notes.push(dangerNote);
    const prompts = [
      ...b.prompts,
      ...split.rules
        .filter((r) => !b.prompts.some((p) => p.name === r.name))
        .map((r) => ({ name: r.name, body: r.body })),
    ];
    for (const p of prompts) {
      if (!a.prompts) {
        notes.push('prompts skipped: unavailable');
        break;
      }
      attempt(`prompt ${p.name}`, () =>
        a.prompts!.put(project.id, p.name, { body: p.body } as never, { kind: 'owner', actor } as never),
      );
    }
    if (Object.keys(config).length) {
      const current = this.deps.db.repos.projects.get(project.id) ?? project;
      try {
        a.config.patchProject(current, config as JsonObject, actor, undefined, {}, { owner: true });
      } catch (err) {
        // Unknown MCP servers or skills on this master: the rest of the config still applies.
        const { mcp: _mcp, skills: _skills, ...rest } = config;
        const why = err instanceof Error ? err.message : String(err);
        if (Object.keys(rest).length < Object.keys(config).length) {
          attempt('config', () =>
            a.config.patchProject(
              this.deps.db.repos.projects.get(project.id) ?? project,
              rest as JsonObject,
              actor,
              undefined,
              {},
              { owner: true },
            ),
          );
          notes.push(`config: MCP/skills selection skipped (${why})`);
        } else notes.push(`config: ${why}`);
      }
    }
    for (const m of b.milestones) {
      attempt(`milestone ${m.title}`, () =>
        a.milestones.create(project, { title: m.title, acceptance: m.acceptance } as never, actor),
      );
    }
    for (const rule of b.automations) {
      attempt(`automation ${rule.name}`, () => a.automations.create({ project: project.id, ...rule } as never, actor));
    }
    this.deps.events?.publish({
      type: 'project.template_applied',
      project_id: project.id,
      actor,
      summary: `template ${template.name} applied to ${project.name}${notes.length ? ` (${notes.length} skipped)` : ''}`,
      data: { template: template.name, counts: counts(b), notes },
    });
    return notes;
  }
}

/** Template checks beyond the schema: valid config without secret values, no file listed twice. */
export function checkBundle(bundle: Bundle): void {
  const problems = configProblems(bundle.config);
  if (Object.hasOwn(bundle.config, 'config_sync')) problems.push('config.config_sync: not part of a template');
  const paths = new Set<string>();
  for (const f of bundle.files) {
    if (paths.has(f.path)) problems.push(`files: ${f.path} is listed twice`);
    paths.add(f.path);
  }
  if (problems.length) {
    throw new HttpError(
      400,
      'validation_failed',
      `invalid template: ${problems.slice(0, 5).join('; ')}`,
      problems.map((message) => ({ path: 'body.bundle', message })),
    );
  }
}

function counts(b: Bundle): Record<string, number> & { total: number } {
  const c = {
    files: b.files.length,
    repos: b.repos.length,
    config: Object.keys(b.config).length,
    automations: b.automations.length,
    milestones: b.milestones.length,
    skills: b.skills.length,
    prompts: b.prompts.length,
  };
  return { ...c, total: Object.values(c).reduce((x, y) => x + y, 0) };
}
