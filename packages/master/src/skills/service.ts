/**
 * Skills library (SPEC §13.2, task 145): built-in skills from code plus custom ones (global or per project, versioned
 * in the entity history). A name resolves project > global > built-in, so a custom skill named like a built-in
 * overrides it in its scope. Config `skills.<mode>` picks the skills a session gets; {@link SkillService.forRun} hands
 * their files to the node, which delivers them to the provider CLI.
 */
import { createHash } from 'node:crypto';
import {
  parseSkillFrontmatter,
  resolveConfig,
  configModeOf,
  SESSION_MODES,
  SKILL_MAX_TOTAL_BYTES,
  skillTokens,
  type ConfigOverrides,
  type JsonObject,
  type Project,
  type ProjectSkill,
  type RunMode,
  type RunSkill,
  type Skill,
  type SkillCreate,
  type SkillPatch,
  type SkillScope,
  withSkillName,
} from '@vibem/shared';
import { clearDeletedRefs } from '../config/cleanup.js';
import { renameInConfig, swapInModeLists } from '../config/rename-refs.js';
import { projectRestriction } from '../auth/authorize.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { SkillRow } from '../db/repositories/skills.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { BUILTIN_SKILLS, GLOBAL_CONTROLLER_SKILLS, type BuiltinSkill } from './builtin.js';

export interface SkillServiceDeps {
  repos: Pick<Repositories, 'skills' | 'projects' | 'config'> & Partial<Pick<Repositories, 'inbox'>>;
  events?: EventBus;
  /** Runs a rename and its config rewrite in one transaction (task VM-104). */
  transaction?: <T>(fn: () => T) => T;
  /** Built-ins (tests pass their own). */
  builtins?: readonly BuiltinSkill[];
}

/** What a history revert puts back of a skill. */
export type SkillRestore = Pick<SkillRow, 'name' | 'description' | 'content' | 'files'>;

const hashOf = (content: string, files: Record<string, string>): string =>
  createHash('sha256')
    .update(JSON.stringify([content, Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]))
    .digest('hex')
    .slice(0, 16);

const SCOPE_RANK: Record<SkillScope, number> = { project: 0, global: 1, builtin: 2 };

export class SkillService {
  private readonly builtins: ReadonlyMap<string, Skill>;

  constructor(private readonly deps: SkillServiceDeps) {
    const at = new Date(0).toISOString();
    this.builtins = new Map(
      (deps.builtins ?? BUILTIN_SKILLS).map((b) => {
        const fm = parseSkillFrontmatter(b.content);
        if ('error' in fm || fm.name !== b.name) throw new Error(`built-in skill ${b.name}: invalid SKILL.md`);
        const files = { ...b.files };
        const skill: Skill = {
          id: `builtin:${b.name}`,
          version: 1,
          name: b.name,
          scope: 'builtin',
          project_id: null,
          description: fm.description,
          content: b.content,
          files,
          overrides_builtin: false,
          hash: hashOf(b.content, files),
          created_at: at,
          updated_at: at,
        };
        return [b.name, skill] as const;
      }),
    );
  }

  private get repos() {
    return this.deps.repos;
  }

  private view(row: SkillRow): Skill {
    return {
      id: row.id,
      version: row.version,
      name: row.name,
      scope: row.project_id ? 'project' : 'global',
      project_id: row.project_id,
      description: row.description,
      content: row.content,
      files: row.files,
      overrides_builtin: this.builtins.has(row.name),
      hash: hashOf(row.content, row.files),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private project(ref: string): Project {
    const p = this.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  }

  /** Built-ins, global skills and (given a project, or for a confined token) that project's own, by name. */
  list(filter: { project?: string; scope?: SkillScope }, grant: Grant | null): Skill[] {
    const own = grant ? projectRestriction(grant) : null;
    const projectId = filter.project ? this.project(filter.project).id : own;
    const out: Skill[] = [
      ...this.builtins.values(),
      ...this.repos.skills.list({ project_id: null }).map((r) => this.view(r)),
      ...(projectId ? this.repos.skills.list({ project_id: projectId }).map((r) => this.view(r)) : []),
      ...(projectId || own !== null
        ? []
        : this.repos.skills
            .list()
            .filter((r) => r.project_id)
            .map((r) => this.view(r))),
    ];
    return out
      .filter((s) => !filter.scope || s.scope === filter.scope)
      .sort((a, b) => a.name.localeCompare(b.name) || SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
  }

  get(id: string, grant: Grant | null): Skill {
    const builtin = id.startsWith('builtin:') ? this.builtins.get(id.slice('builtin:'.length)) : undefined;
    if (builtin) return builtin;
    const row = this.repos.skills.get(id);
    const own = grant ? projectRestriction(grant) : null;
    if (!row || (own !== null && row.project_id !== null && row.project_id !== own)) {
      throw HttpError.notFound('skill not found');
    }
    return this.view(row);
  }

  /** Global skills are changed by the owner and the global controller; project tokens only touch their project's. */
  private assertWritable(projectId: string | null, grant: Grant | null): void {
    if (!grant || grant.kind === 'owner') return;
    const own = projectRestriction(grant);
    if (projectId === null && own !== null) {
      throw new HttpError(403, 'forbidden', 'global skills are changed by the owner or the global controller');
    }
    if (projectId !== null && own !== null && projectId !== own) {
      throw new HttpError(403, 'forbidden', 'this token is confined to another project');
    }
  }

  private validate(content: string, files: Record<string, string>): { name: string; description: string } {
    const fm = parseSkillFrontmatter(content);
    if ('error' in fm) throw HttpError.badRequest(`SKILL.md: ${fm.error}`, { field: 'content' });
    const total = Buffer.byteLength(content) + Object.values(files).reduce((n, f) => n + Buffer.byteLength(f), 0);
    if (total > SKILL_MAX_TOTAL_BYTES) {
      throw HttpError.badRequest(`a skill is at most ${SKILL_MAX_TOTAL_BYTES / 1024} KB with its files`);
    }
    return fm;
  }

  create(body: SkillCreate, grant: Grant | null, actor: string): Skill {
    const projectId = body.project ? this.project(body.project).id : null;
    this.assertWritable(projectId, grant);
    const files = body.files ?? {};
    const fm = this.validate(body.content, files);
    if (this.repos.skills.byName(projectId, fm.name)) {
      throw HttpError.conflict(`skill ${fm.name} already exists ${projectId ? 'in this project' : 'globally'}`, {
        reason: 'exists',
      });
    }
    const row = this.repos.skills.create({
      project_id: projectId,
      name: fm.name,
      description: fm.description,
      content: body.content,
      files,
    });
    this.publish('skill.created', row, actor, `skill ${row.name} added`);
    return this.view(row);
  }

  patch(id: string, body: SkillPatch, ifMatch: number[] | undefined, grant: Grant | null, actor: string): Skill {
    const row = this.writable(id, grant);
    checkVersion(row, ifMatch);
    const given = body.content ?? row.content;
    const content = body.name !== undefined ? withSkillName(given, body.name) : given;
    const files = body.files ?? row.files;
    const fm = this.validate(content, files);
    const renamed = fm.name !== row.name;
    if (renamed && this.repos.skills.byName(row.project_id, fm.name)) {
      throw HttpError.conflict(`skill ${fm.name} already exists ${row.project_id ? 'in this project' : 'globally'}`, {
        reason: 'exists',
        field: 'name',
      });
    }
    const contentChanged = content !== row.content;
    return this.atomic(() => {
      const updated = this.repos.skills.update(id, {
        ...(contentChanged ? { content, description: fm.description } : {}),
        ...(renamed ? { name: fm.name } : {}),
        ...(body.files !== undefined ? { files } : {}),
      })!;
      if (renamed) {
        const config = this.renameInConfig(row, fm.name);
        this.publish('skill.renamed', updated, actor, `skill renamed ${row.name} → ${fm.name}`, {
          from: row.name,
          config,
        });
      }
      this.publish('skill.updated', updated, actor, `skill ${updated.name} changed`);
      return this.view(updated);
    });
  }

  /** The name an earlier version gives a skill back, or the 409 when another skill of its scope has it now (VM-2292). */
  assertRestorable(id: string, data: Partial<SkillRestore>): string | undefined {
    const row = this.repos.skills.get(id);
    const name = data.name ?? row?.name;
    if (!row || !name || name === row.name) return name;
    if (this.repos.skills.byName(row.project_id, name)) {
      throw HttpError.conflict(
        `the skill was called ${name} then, and another skill has that name now; rename or delete that one first`,
        { reason: 'exists', field: 'name' },
      );
    }
    return name;
  }

  /**
   * Writes an earlier version back (history revert and undo, SPEC §17.18; VM-2292): with its name, which the file and
   * the settings that list the skill follow like any rename. Returns the event's seq.
   */
  restore(id: string, data: Partial<SkillRestore>, actor: string, why: string): number | undefined {
    const row = this.repos.skills.get(id);
    if (!row) throw HttpError.conflict('the skill was deleted; it cannot be reverted');
    const name = this.assertRestorable(id, data)!;
    // A version recorded with another name in its file (a revert before VM-2292) is put right.
    const content = withSkillName(data.content ?? row.content, name);
    return this.atomic(() => {
      const updated = this.repos.skills.update(id, { ...data, name, content })!;
      if (name !== row.name) {
        const config = this.renameInConfig(row, name);
        this.publish('skill.renamed', updated, actor, `skill renamed ${row.name} → ${name}`, {
          from: row.name,
          config,
        });
      }
      return this.publish('skill.updated', updated, actor, `skill ${name} ${why}`, { reverted: true })?.seq;
    });
  }

  /**
   * `skills.<mode>` lists follow a rename (task VM-104): a project skill's own project only; a global skill the global
   * config and every project that has no skill of the old name of its own (that one would still answer to it).
   */
  private renameInConfig(row: SkillRow, to: string): string[] {
    const swap = swapInModeLists('skills', row.name, to);
    const repos = this.repos;
    if (row.project_id) {
      const project = repos.projects.get(row.project_id);
      const next = project?.config_overrides ? swap(project.config_overrides as JsonObject) : null;
      if (!project || !next) return [];
      repos.projects.update(project.id, { config_overrides: next });
      return [project.slug];
    }
    const shadowed = new Set(
      repos.skills
        .list()
        .filter((r) => r.project_id && r.name === row.name)
        .map((r) => r.project_id),
    );
    return renameInConfig(
      {
        config: repos.config,
        projects: {
          list: () => repos.projects.list().filter((p) => !shadowed.has(p.id)),
          update: (id, patch) => repos.projects.update(id, patch),
        } as Pick<Repositories, 'projects'>['projects'],
      },
      swap,
    );
  }

  private atomic<T>(fn: () => T): T {
    return this.deps.transaction ? this.deps.transaction(fn) : fn();
  }

  delete(id: string, grant: Grant | null, actor: string, ifMatch?: number[]): { ok: true } {
    const row = checkVersion(this.writable(id, grant), ifMatch);
    return this.atomic(() => {
      this.repos.skills.delete(id);
      const config = this.clearFromConfig(row);
      this.publish(
        'skill.deleted',
        row,
        actor,
        `skill ${row.name} removed${config.length ? ` (removed from skills lists in ${config.join(', ')})` : ''}`,
        { config },
      );
      return { ok: true as const };
    });
  }

  /**
   * `skills.<mode>` lists lose a deleted skill's name where nothing else answers to it any more (task VM-234): a
   * built-in of that name, or for a project skill a global one, still does — then nothing changes. A global skill
   * leaves the global config and every project without its own skill of that name.
   */
  private clearFromConfig(row: SkillRow): string[] {
    const inbox = this.repos.inbox;
    if (!inbox || this.builtins.has(row.name)) return [];
    const others = this.repos.skills.list().filter((r) => r.name === row.name && r.id !== row.id);
    const deps = { repos: { ...this.repos, inbox }, events: this.deps.events };
    if (row.project_id) {
      if (others.some((r) => r.project_id === null)) return [];
      return clearDeletedRefs(deps, 'skill', row.name, { global: false, projectIds: [row.project_id] }).changed;
    }
    const own = new Set(others.map((r) => r.project_id).filter((p): p is string => !!p));
    const projectIds = this.repos.projects
      .list()
      .map((p) => p.id)
      .filter((p) => !own.has(p));
    return clearDeletedRefs(deps, 'skill', row.name, { global: true, projectIds }).changed;
  }

  private writable(id: string, grant: Grant | null): SkillRow {
    if (id.startsWith('builtin:')) {
      throw new HttpError(
        403,
        'forbidden',
        'built-in skills are read-only: add a skill with the same name to override',
      );
    }
    const row = this.repos.skills.get(id);
    const own = grant ? projectRestriction(grant) : null;
    if (!row || (own !== null && row.project_id !== null && row.project_id !== own)) {
      throw HttpError.notFound('skill not found');
    }
    this.assertWritable(row.project_id, grant);
    return row;
  }

  private publish(type: string, row: SkillRow, actor: string, summary: string, extra?: object) {
    return this.deps.events?.publish({
      type,
      actor,
      ...(row.project_id ? { project_id: row.project_id } : {}),
      summary,
      data: {
        id: row.id,
        name: row.name,
        scope: row.project_id ? 'project' : 'global',
        version: row.version,
        ...extra,
      } as never,
    });
  }

  /** The skill each name resolves to for a project: project > global > built-in, plus what it shadows. */
  private resolved(projectId: string): Map<string, { skill: Skill; shadows: SkillScope[] }> {
    const byName = new Map<string, Skill[]>();
    const add = (s: Skill) => byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
    for (const s of this.builtins.values()) add(s);
    for (const r of this.repos.skills.list({ project_id: null })) add(this.view(r));
    for (const r of this.repos.skills.list({ project_id: projectId })) add(this.view(r));
    const out = new Map<string, { skill: Skill; shadows: SkillScope[] }>();
    for (const [name, all] of byName) {
      const [winner, ...rest] = all.sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
      out.set(name, { skill: winner!, shadows: rest.map((s) => s.scope) });
    }
    return out;
  }

  private config(project: Pick<Project, 'config_overrides'>) {
    return resolveConfig({
      global: (this.repos.config.get()?.data ?? {}) as ConfigOverrides,
      project: project.config_overrides as ConfigOverrides,
    }).config;
  }

  /** Every skill a project can use, with the modes that enable it and its context cost (`GET /projects/:id/skills`). */
  forProject(ref: string): ProjectSkill[] {
    const project = this.project(ref);
    const config = this.config(project);
    return [...this.resolved(project.id).values()]
      .map(({ skill, shadows }) => {
        const t = skillTokens(skill);
        return {
          ...skill,
          modes: SESSION_MODES.filter((m) => config.skills[m].includes(skill.name)),
          tokens_always: t.always,
          tokens_on_use: t.on_use,
          shadows,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The skills a run of `mode` gets (config `skills.<mode>`, unknown names skipped) and their stamps
   * (`name@hash`, SPEC §17.7). A global controller session (the internal project, task 77) also gets
   * {@link GLOBAL_CONTROLLER_SKILLS} unless that project sets its own `skills.controller` (task 146).
   */
  forRun(
    project: Pick<Project, 'id' | 'config_overrides'> & { internal?: boolean },
    mode: RunMode,
  ): { skills: RunSkill[]; stamps: string[]; missing: string[] } {
    const resolved = this.resolved(project.id);
    const skills: RunSkill[] = [];
    const missing: string[] = [];
    const names = [...this.config(project).skills[configModeOf(mode)]];
    const ownList = (project.config_overrides as { skills?: { controller?: unknown } } | null)?.skills?.controller;
    if (project.internal && mode === 'controller' && ownList === undefined) names.push(...GLOBAL_CONTROLLER_SKILLS);
    for (const name of new Set(names)) {
      const hit = resolved.get(name);
      if (!hit) missing.push(name);
      else skills.push({ name, content: hit.skill.content, files: { ...hit.skill.files } });
    }
    return {
      skills,
      stamps: skills.map((s) => `${s.name}@${resolved.get(s.name)!.skill.hash}`),
      missing,
    };
  }
}
