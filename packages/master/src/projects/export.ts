/**
 * Project export (SPEC §17.16, task VM-23): one JSON archive with the project row and the rows of every entity type
 * it owns — repos, milestones, tasks, lanes, memory, prompts with their versions, skills, project MCP servers,
 * automations, runbooks, schedules, pause points, task notes, pipelines, waiting follow-ups, git links (pull requests and
 * synced issues) and the entity history; optionally the artifact
 * manifest and the finished runs with their transcripts. Rows are the database rows (column names = API field names).
 * Secret values never go in: only the names of the secrets the project uses, and every string is passed through the
 * vault's redactor as a last guard. The internal project (the global controller's workspace) exports too, marked
 * `source.internal` (task VM-1542).
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import {
  PROJECT_ARCHIVE_ENTITIES,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_VERSION,
  PROJECT_ARCHIVE_PART_ENTITIES,
  PROJECT_ARCHIVE_PARTS,
  VERSION,
  parseArchiveParts,
  parseExternalSecretRef,
  type JsonObject,
  type ProjectArchivePart,
  type Project,
  type ProjectArchive,
  type ProjectArchiveEntity,
  type ProjectArchiveSecret,
  type TranscriptEntry,
} from '@vibem/shared';
import { withoutDangerKeys } from '../auth/presets.js';
import { migrationState, type MasterDatabase } from '../db/index.js';
import * as t from '../db/schema.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import type { Redactor } from '../redact.js';
import type { TranscriptStore } from '../transcripts/store.js';
import { provisionedOnImport, type RepoHistory } from './history.js';

/** Run statuses whose runs are over (exported with `transcripts`); `idle` sessions are imported as stopped. */
export const FINISHED_RUN_STATUSES = ['succeeded', 'failed', 'stopped', 'lost', 'yielded', 'limited', 'idle'] as const;

/** `{{secret:NAME}}` references in config, MCP env/headers, … */
const SECRET_REF = /\{\{secret:([A-Za-z0-9_.-]+)\}\}/g;

type Row = Record<string, unknown>;

export interface ProjectExportOptions {
  artifacts?: boolean | undefined;
  transcripts?: boolean | undefined;
  /** Git bundles of the provider-hosted repos (task VM-774; {@link ProjectExporter.exportWithHistory}). */
  repos?: boolean | undefined;
  /** Only these parts / every part but these, comma-separated (VM-1487). */
  only?: string | undefined;
  skip?: string | undefined;
  /** Only the open tasks (VM-1487). */
  open_tasks?: boolean | undefined;
}

/** Task statuses that are over: left out with `open_tasks`. */
const CLOSED_TASK_STATUSES = new Set(['done', 'verified', 'cancelled']);

/** The parts an export takes (VM-1487): `only`, else every part, minus `skip`; 400 for an unknown or empty choice. */
export function exportParts(options: Pick<ProjectExportOptions, 'only' | 'skip'>): ProjectArchivePart[] {
  let only: ProjectArchivePart[];
  let skip: ProjectArchivePart[];
  try {
    only = options.only ? parseArchiveParts(options.only) : [...PROJECT_ARCHIVE_PARTS];
    skip = options.skip ? parseArchiveParts(options.skip) : [];
  } catch (err) {
    throw new HttpError(400, 'validation_failed', (err as Error).message);
  }
  const parts = only.filter((p) => !skip.includes(p));
  if (parts.length === 0) throw new HttpError(400, 'validation_failed', 'no part left to export');
  return PROJECT_ARCHIVE_PARTS.filter((p) => parts.includes(p));
}

export interface ProjectExporterOptions {
  db: Pick<MasterDatabase, 'db' | 'sqlite' | 'repos'>;
  /** The vault's redactor: registered secret values are replaced in every string of the archive. */
  redactor?: Pick<Redactor, 'redactValues'>;
  transcripts?: TranscriptStore;
  events?: EventBus;
  now?: () => string;
  /** Bundles repo history (task VM-774). */
  history?: Pick<RepoHistory, 'bundles'>;
  /** Kind of the project's git provider (`builtin`, `github`, …; task VM-1519); undefined = unknown. */
  providerKind?: (projectId: string) => string | undefined;
}

export class ProjectExporter {
  constructor(private readonly opts: ProjectExporterOptions) {}

  /**
   * {@link export}, plus with `repos` the git history of every repo import would provision anew (task VM-774), added
   * after the redaction pass (a bundle is binary data, not text to redact).
   */
  async exportWithHistory(
    project: Project,
    options: ProjectExportOptions = {},
    actor = 'system',
  ): Promise<ProjectArchive> {
    if (!options.repos) return this.export(project, options, actor);
    if (!this.opts.history) throw HttpError.conflict('this master cannot export repo history');
    const hosted = this.opts.db.repos.repos
      .list(project.id)
      .filter(
        (r) =>
          r.remote &&
          provisionedOnImport(r as unknown as Record<string, unknown>, project.git_provider, this.kindOf(project.id)),
      );
    const bundles = await this.opts.history.bundles(hosted);
    const archive = this.export(project, options, actor);
    return {
      ...archive,
      options: { ...archive.options, repos: true },
      counts: { ...archive.counts, repo_history: bundles.length },
      git_bundles: bundles,
    };
  }

  private kindOf(projectId: string): string | undefined {
    try {
      return this.opts.providerKind?.(projectId);
    } catch {
      return undefined;
    }
  }

  export(project: Project, options: ProjectExportOptions = {}, actor = 'system'): ProjectArchive {
    const { db } = this.opts.db;
    const pid = project.id;
    const byProject = <T extends SQLiteTable & { project_id: unknown }>(table: T): Row[] =>
      db
        .select()
        .from(table as SQLiteTable)
        .where(eq((table as unknown as typeof t.tasks).project_id, pid))
        .all() as Row[];

    const parts = exportParts(options);
    const projectRow = db.select().from(t.projects).where(eq(t.projects.id, pid)).get() as Row | undefined;
    if (!projectRow) throw HttpError.notFound('project not found');
    // Trash bookkeeping is the source's own business.
    const { deletion: _deletion, deleted_at: _deletedAt, purge_at: _purgeAt, ...projectData } = projectRow;
    // Without `settings` the project travels as its name and shape only (VM-1487).
    if (!parts.includes('settings')) Object.assign(projectData, { config_overrides: {}, definition_of_done: '' });
    // Danger switches never travel (VM-2026, SPEC §10): the import would turn them on without the password.
    else if (projectData.config_overrides && typeof projectData.config_overrides === 'object') {
      projectData.config_overrides = withoutDangerKeys(projectData.config_overrides as JsonObject).doc;
    }

    const prompts = db.select().from(t.prompts).where(eq(t.prompts.project_id, pid)).all() as Row[];
    const promptIds = prompts.map((p) => p.id as string);
    const entities: Record<ProjectArchiveEntity, Row[]> = {
      repos: byProject(t.repos),
      milestones: byProject(t.milestones),
      tasks: byProject(t.tasks),
      lanes: byProject(t.lanes),
      memories: byProject(t.memories),
      prompts,
      prompt_versions: promptIds.length
        ? (db.select().from(t.promptVersions).where(inArray(t.promptVersions.prompt_id, promptIds)).all() as Row[])
        : [],
      skills: byProject(t.skills),
      mcp_servers: db
        .select()
        .from(t.mcpCatalog)
        .where(and(eq(t.mcpCatalog.scope, 'project'), eq(t.mcpCatalog.project_id, pid)))
        .all() as Row[],
      automations: byProject(t.automations),
      runbooks: byProject(t.runbooks),
      schedules: byProject(t.schedules),
      pause_points: byProject(t.pausePoints),
      task_notes: byProject(t.taskNotes),
      pipelines: byProject(t.pipelines),
      // Fired and cancelled ones are done with (VM-1541).
      followups: db
        .select()
        .from(t.followups)
        .where(and(eq(t.followups.project_id, pid), eq(t.followups.status, 'waiting')))
        .all() as Row[],
      git_links: byProject(t.gitLinks),
      history: (db.select().from(t.entityHistory).where(eq(t.entityHistory.project_id, pid)).all() as Row[]).map(
        ({ seq: _seq, event_seq: _eventSeq, ...rest }) => rest,
      ),
      artifacts: options.artifacts ? byProject(t.artifacts).map(({ store_ref: _ref, ...rest }) => rest) : [],
      runs: options.transcripts ? this.runs(pid) : [],
    };
    this.pick(entities, parts, options, pid);

    const secrets = this.secrets(pid, entities, projectData);
    const kind = this.kindOf(pid);
    const archive: ProjectArchive = {
      format: PROJECT_ARCHIVE_FORMAT,
      format_version: PROJECT_ARCHIVE_VERSION,
      exported_at: this.opts.now?.() ?? new Date().toISOString(),
      source: {
        version: VERSION,
        migration: migrationTag(this.opts.db.sqlite),
        project_id: pid,
        slug: project.slug,
        key_prefix: project.key_prefix,
        git_provider: project.git_provider,
        ...(kind !== undefined ? { git_provider_kind: kind } : {}),
        // The global controller's workspace (VM-1542): import fills the target's internal project.
        ...(project.internal ? { internal: true } : {}),
      },
      options: {
        artifacts: Boolean(options.artifacts),
        transcripts: Boolean(options.transcripts),
        ...(options.open_tasks ? { open_tasks: true } : {}),
      },
      parts,
      project: projectData,
      entities,
      secrets,
      refs: this.refs(projectData),
      counts: Object.fromEntries(PROJECT_ARCHIVE_ENTITIES.map((e) => [e, entities[e].length])),
    };
    this.opts.events?.publish({
      type: 'project.exported',
      project_id: pid,
      actor,
      summary: `project ${project.name} exported${options.transcripts ? ' with transcripts' : ''}`,
      data: { counts: archive.counts, secrets: secrets.length },
    });
    // Last guard: a secret value pasted into a task, memory or transcript leaves as [redacted].
    return this.opts.redactor ? this.opts.redactor.redactValues(archive) : archive;
  }

  /**
   * Keeps the chosen parts (VM-1487): the other entities go empty; open tasks only with `open_tasks` (their notes,
   * follow-ups along); the milestones the tasks use stay even without `milestones`, so tasks and milestones fit; history
   * keeps only rows of what travels.
   */
  private pick(
    entities: Record<ProjectArchiveEntity, Row[]>,
    parts: readonly ProjectArchivePart[],
    options: ProjectExportOptions,
    pid: string,
  ): void {
    const all = parts.length === PROJECT_ARCHIVE_PARTS.length;
    const kept = new Set(parts.flatMap((p) => PROJECT_ARCHIVE_PART_ENTITIES[p]));
    const milestones = entities.milestones;
    for (const p of PROJECT_ARCHIVE_PARTS) {
      for (const e of PROJECT_ARCHIVE_PART_ENTITIES[p]) if (!kept.has(e)) entities[e] = [];
    }
    if (options.open_tasks) {
      entities.tasks = entities.tasks.filter((r) => !CLOSED_TASK_STATUSES.has(String(r.status)));
    }
    const taskIds = new Set(entities.tasks.map((r) => r.id));
    entities.task_notes = entities.task_notes.filter((r) => taskIds.has(r.task_id));
    entities.followups = entities.followups.filter((r) => taskIds.has(r.task_id));
    if (!kept.has('milestones')) {
      const used = new Set(entities.tasks.map((r) => r.milestone_id).filter(Boolean));
      entities.milestones = milestones.filter((r) => used.has(r.id));
    }
    if (all && !options.open_tasks) return;
    // History of what travels only (and of the project's settings with them).
    const ids = new Set<unknown>(parts.includes('settings') ? [pid] : []);
    for (const [entity, rows] of Object.entries(entities) as [ProjectArchiveEntity, Row[]][]) {
      if (entity !== 'history') for (const r of rows) ids.add(r.id ?? r.name);
    }
    entities.history = entities.history.filter((r) => ids.has(r.entity_id));
  }

  /** Finished runs, each with its transcript entries (`transcript`). */
  private runs(pid: string): Row[] {
    const { db } = this.opts.db;
    const rows = db
      .select()
      .from(t.runs)
      .where(and(eq(t.runs.project_id, pid), inArray(t.runs.status, [...FINISHED_RUN_STATUSES])))
      .all() as Row[];
    return rows.map((r) => ({ ...r, transcript: this.transcript(r.id as string) }));
  }

  private transcript(runId: string): TranscriptEntry[] {
    const store = this.opts.transcripts;
    if (!store) return [];
    const out: TranscriptEntry[] = [];
    for (;;) {
      const batch = store.read(runId, out.at(-1)?.seq ?? 0, 1000);
      if (batch.length === 0) break;
      out.push(...batch);
    }
    return out;
  }

  /** Names of the secrets the project uses (scoped to it, repo credentials, `{{secret:…}}`). */
  private secrets(pid: string, entities: Record<ProjectArchiveEntity, Row[]>, project: Row): ProjectArchiveSecret[] {
    const uses = new Map<string, { as: Set<ProjectArchiveSecret['used_as'][number]>; where: Set<string> }>();
    const add = (name: unknown, as: ProjectArchiveSecret['used_as'][number], where: string) => {
      if (typeof name !== 'string' || !name) return;
      const entry = uses.get(name) ?? { as: new Set(), where: new Set() };
      entry.as.add(as);
      entry.where.add(where);
      uses.set(name, entry);
    };
    const { secrets } = this.opts.db.repos;
    for (const s of secrets.listForProject(pid)) add(s.name, 'project', 'run environment');
    for (const repo of entities.repos) {
      add(repo.credential, 'repo_credential', `repo ${String(repo.name)}`);
      for (const m of (repo.mirrors as { name?: string; credential?: string | null }[] | null) ?? []) {
        add(m.credential, 'mirror_credential', `mirror ${m.name ?? '?'} of repo ${String(repo.name)}`);
      }
    }
    // `{{secret:NAME}}` references, named by the row that holds them (task VM-1519).
    const refsIn = (value: unknown, where: string) => {
      for (const m of JSON.stringify(value).matchAll(SECRET_REF)) add(m[1], 'reference', where);
    };
    refsIn(project, 'project config');
    // Pipelines name vault secrets directly (`secrets[].secret`, `*_secret`, webhook triggers; VM-1541).
    for (const p of entities.pipelines) {
      for (const name of pipelineSecrets(p)) add(name, 'reference', `pipeline ${String(p.name)}`);
    }
    const { runs: _runs, history: _history, ...configLike } = entities;
    for (const [entity, rows] of Object.entries(configLike) as [string, Row[]][]) {
      for (const row of rows) {
        const label = row.name ?? row.key ?? row.title ?? row.id;
        refsIn(row, `${entity} ${typeof label === 'string' ? label : '?'}`);
      }
    }
    return [...uses.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, e]) => ({ name, used_as: [...e.as].sort(), where: [...e.where].sort() }));
  }

  /** Global (non-built-in) MCP servers and custom skills whose names the project's config mentions. */
  private refs(project: Row): ProjectArchive['refs'] {
    const { db } = this.opts.db;
    const names = new Set<string>();
    collectStrings(project.config_overrides, names);
    const mcp = (
      db
        .select({ name: t.mcpCatalog.name })
        .from(t.mcpCatalog)
        .where(and(eq(t.mcpCatalog.scope, 'global'), eq(t.mcpCatalog.builtin, false)))
        .all() as { name: string }[]
    )
      .map((r) => r.name)
      .filter((n) => names.has(n));
    const skills = (
      db.select({ name: t.skills.name }).from(t.skills).where(isNull(t.skills.project_id)).all() as { name: string }[]
    )
      .map((r) => r.name)
      .filter((n) => names.has(n));
    return { mcp_servers: mcp.sort(), skills: skills.sort() };
  }
}

/**
 * Vault secret names a pipeline row uses: values of `secret` / `…_secret` keys anywhere in it (env secrets, webhook
 * triggers, target credentials, secret headers). External refs (`<integration>:<path>`) are not vault names.
 */
export function pipelineSecrets(row: Row): string[] {
  const out = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) for (const v of value) walk(v);
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if ((k === 'secret' || k.endsWith('_secret')) && typeof v === 'string') {
          if (v && !parseExternalSecretRef(v)) out.add(v);
        } else walk(v);
      }
    }
  };
  for (const key of ['triggers', 'secrets', 'steps', 'rollback_steps']) walk(row[key]);
  return [...out];
}

/** Every string (values and keys) of a JSON value. */
export function collectStrings(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') into.add(value);
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, into);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      collectStrings(v, into);
    }
  }
}

function migrationTag(sqlite: MasterDatabase['sqlite']): string | null {
  try {
    const { applied, known } = migrationState(sqlite);
    return `${applied}/${known}`;
  } catch {
    return null;
  }
}
