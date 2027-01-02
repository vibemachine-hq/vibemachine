/**
 * Project import (SPEC §17.16, task VM-23): an archive from `ProjectExporter` becomes a new project on this master.
 * Every id is new (the archive may come back to its own master); task keys follow the new key prefix with the same
 * numbers. References between the archived rows (parents, dependencies, milestones, superseded memory, lanes, history)
 * are rewritten through one id map: any string value equal to an archived id or task key becomes the new one.
 *
 * Repos are re-linked to this master's git provider: a repo the source's provider hosted for the project gets a new
 * one here (empty; the workspace seeded from the template), an external remote stays linked, and `remotes` names a
 * remote per repo (e.g. where the owner pushed the history). An archive with git bundles (task VM-774) fills each
 * provisioned repo with its history instead of the template seed. Live state does not travel: in-progress tasks go back to
 * ready, waiting ones to blocked, an active project arrives paused.
 */
import { and, eq, getTableColumns } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { FOLLOWUP_WHEN_PATTERN, migrateConfigLayer } from '@vibem/shared';
import type {
  GitProvider,
  JsonObject,
  Project,
  ProjectArchive,
  ProjectArchiveBundle,
  ProjectArchiveEntity,
  ProjectImportResult,
  RepoMirror,
  TranscriptEntry,
} from '@vibem/shared';
import { dangerDroppedNote, withoutDangerKeys } from '../auth/presets.js';
import { formatTaskKey, type MasterDatabase } from '../db/index.js';
import * as t from '../db/schema.js';
import { ConfigService } from '../config/service.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';
import { splitRuleExtras, type RuleExtra } from '../prompts/rules-migration.js';
import type { TranscriptStore } from '../transcripts/store.js';
import { searchRows } from '../transcripts/service.js';
import { BUILTIN_KIND, provisionedOnImport, type RepoHistory } from './history.js';
import { checkIntegration } from './repos.js';
import { providerHosts, type ProjectService, type SecretLookup } from './service.js';

type Row = Record<string, unknown>;

/** Stands for the project that does not exist yet: only integrations open to every project match it. */
const NEW_PROJECT = '(new project)';

export interface ProjectImportInput {
  archive: ProjectArchive;
  name?: string | undefined;
  key_prefix?: string | undefined;
  git_provider?: string | undefined;
  remotes?: Record<string, string> | undefined;
  dry_run?: boolean | undefined;
  /** An existing project (id or slug) to import into (VM-1487). */
  into?: string | undefined;
  /** How the archived config meets the existing project's: merge (default) or replace. */
  settings?: 'merge' | 'replace' | undefined;
}

export interface ProjectImporterOptions {
  db: Pick<MasterDatabase, 'db' | 'repos' | 'transaction'>;
  projects: Pick<ProjectService, 'create'>;
  /** Writes the imported settings as a version of the project (VM-2248); default: one over `db` and `events`. */
  config?: Pick<ConfigService, 'checkImported' | 'importProject'>;
  secrets?: SecretLookup;
  /** The git integration a repo is hosted with (`repos.host`, VM-3117), as `RepoServiceOptions.host`. */
  host?: (ref: string, projectId: string) => Promise<{ name: string; git: GitProvider }>;
  transcripts?: TranscriptStore;
  events?: EventBus;
  newId: () => string;
  /** Pushes archived repo history into provisioned repos (task VM-774). */
  history?: Pick<RepoHistory, 'verify' | 'push'>;
  /** This master's git providers by name (task VM-1519: an external provider's repos connect to the same one). */
  gitProviders?: { get(name: string): unknown; closedToNewProjects?(name: string): string | undefined };
  /**
   * The master's internal project (task VM-1542): an archive of the internal project fills it instead of creating a
   * project. `current` = it if it exists yet, `ensure` creates it on first use (the global controller's).
   */
  internal?: { current(): Project | undefined; ensure(): Promise<Project> };
  /**
   * The git provider of a project (pushes the internal workspace's history with its credential; says whether a repo's
   * pull request mode and issue sync work here, VM-2245) and the one a new project would get (the dry run's answer).
   */
  gitFor?: {
    forProject(projectId: string): Pick<GitProvider, 'gitCredential'> & ModeProvider;
    forNewProject?(name?: string): { git: ModeProvider };
  };
  /**
   * Whether the issues of a project, or of a new one with this config layer (the dry run), come from an issue tracker:
   * then issue sync works on any repo that is kept (VM-2873).
   */
  tracker?: { hasTracker(projectId: string): boolean; hasTrackerWith(layer: JsonObject): boolean };
}

/** Entities whose rows have a unique name (or key) per project: an import into an existing project must not clash. */
const UNIQUE_NAMES: Partial<Record<ProjectArchiveEntity, { table: SQLiteTable; column: 'name' | 'key' }>> = {
  milestones: { table: t.milestones, column: 'key' },
  lanes: { table: t.lanes, column: 'key' },
  prompts: { table: t.prompts, column: 'name' },
  skills: { table: t.skills, column: 'name' },
  runbooks: { table: t.runbooks, column: 'name' },
  pipelines: { table: t.pipelines, column: 'name' },
};

/** Tables the archived entity arrays go into (artifacts are a manifest only: their content stays on the source). */
const TABLES: Partial<Record<ProjectArchiveEntity, SQLiteTable>> = {
  milestones: t.milestones,
  tasks: t.tasks,
  lanes: t.lanes,
  memories: t.memories,
  prompts: t.prompts,
  prompt_versions: t.promptVersions,
  skills: t.skills,
  mcp_servers: t.mcpCatalog,
  automations: t.automations,
  runbooks: t.runbooks,
  schedules: t.schedules,
  pause_points: t.pausePoints,
  task_notes: t.taskNotes,
  pipelines: t.pipelines,
  followups: t.followups,
  git_links: t.gitLinks,
  history: t.entityHistory,
  runs: t.runs,
};
/** Entities whose rows get a new `id`. */
const WITH_ID: readonly ProjectArchiveEntity[] = [
  'milestones',
  'tasks',
  'lanes',
  'memories',
  'prompts',
  'skills',
  'automations',
  'runbooks',
  'schedules',
  'pause_points',
  'task_notes',
  'pipelines',
  'followups',
  'git_links',
  'runs',
];

/**
 * An imported schedule has not fired on this master, and its archived next time may have passed (VM-2414): the import's
 * event makes `ScheduleService.recompute()` give it its next time from now.
 */
export const NEVER_FIRED = { next_run_at: null, last_run_at: null, last_status: null, last_error: null } as const;

/** What decides whether a repo's pull request mode and issue sync work on a git provider. */
type ModeProvider = Pick<GitProvider, 'name' | 'capabilities' | 'listIssues'>;

interface PlannedRepo {
  row: Row;
  input: {
    name: string;
    role: 'workspace' | 'code' | 'reference';
    remote?: string;
    path?: string;
    default_branch?: string;
    readonly?: boolean;
    push_allow?: string[];
    push_deny?: string[];
    agent_branch_pattern?: string;
    merge_to?: string;
    credential?: string | null;
    mirrors?: RepoMirror[];
  };
  action: 'provisioned' | 'kept' | 'remote';
  /** Credentials missing in this vault (VM-1517): set on the repo after the import, unchecked, so runs wait for them. */
  pending?: { credential?: string; mirrors: RepoMirror[] };
}

export class ProjectImporter {
  private readonly config: Pick<ConfigService, 'checkImported' | 'importProject'>;

  constructor(private readonly opts: ProjectImporterOptions) {
    this.config = opts.config ?? new ConfigService({ db: opts.db, ...(opts.events ? { events: opts.events } : {}) });
  }

  /** Rows, versions and their events together: listeners hear of the import only once all of it is stored. */
  private atomic<T>(fn: () => T): T {
    const run = () => this.opts.db.transaction(fn);
    return this.opts.events ? this.opts.events.atomic(run) : run();
  }

  async import(given: ProjectImportInput, actor: string): Promise<ProjectImportResult> {
    const archived = given.archive.project.config_overrides;
    const layer =
      archived && typeof archived === 'object' && !Array.isArray(archived) ? (archived as JsonObject) : null;
    // Danger switches never travel (VM-2026, SPEC §10/§17.16.1): an archive taken while a preset was on, or a
    // pre-VM-1929 one with `controllers.allow_all`, must not turn it on here without the owner password.
    const stripped = layer ? withoutDangerKeys(layer) : undefined;
    // An older archive is read as its current form before anything compares or stores it (VM-2028): pre-VM-1735 run
    // instructions become rules prompts of the archive, so a project that has one of that name keeps its own (VM-2294),
    // retired keys their successors (the dry run lists what is stored).
    const split = stripped ? splitRuleExtras(stripped.doc) : undefined;
    const migrated = stripped ? migrateConfigLayer(split?.layer ?? stripped.doc) : undefined;
    const config = migrated?.doc as JsonObject | undefined;
    const archivedPrompts = new Set(given.archive.entities.prompts.map((p) => String(p.name)));
    const rules = (split?.rules ?? []).filter((r) => !archivedPrompts.has(r.name));
    const input =
      config !== undefined && config !== archived
        ? {
            ...given,
            archive: {
              ...given.archive,
              project: { ...given.archive.project, config_overrides: config },
              entities: this.withRules(given.archive, rules, actor),
            },
          }
        : given;
    const result = await this.importArchive(input, actor);
    const notes = [
      dangerDroppedNote(stripped?.dropped ?? [], 'imported'),
      ...rules.map((r) => `\`${r.key}\` of the archive is its rules prompt \`${r.name}\``),
      ...(migrated?.changes ?? []).map((c) => `config: ${c.note}`),
    ].filter((n): n is string => !!n);
    return notes.length ? { ...result, notes: [...notes, ...result.notes] } : result;
  }

  /** The archive's rows with `rules` as prompts of version 1. */
  private withRules(archive: ProjectArchive, rules: readonly RuleExtra[], actor: string): ProjectArchive['entities'] {
    const at = archive.exported_at;
    const rows = rules.map((r) => ({ ...r, id: this.opts.newId() }));
    return {
      ...archive.entities,
      prompts: [
        ...archive.entities.prompts,
        ...rows.map(({ id, name, body }) => ({
          id,
          scope: 'project',
          name,
          body,
          version: 1,
          agent_editable: false,
          updated_at: at,
        })),
      ],
      prompt_versions: [
        ...archive.entities.prompt_versions,
        ...rows.map(({ id, body }) => ({ prompt_id: id, version: 1, body, diff: '', author: actor, created_at: at })),
      ],
    };
  }

  private async importArchive(input: ProjectImportInput, actor: string): Promise<ProjectImportResult> {
    if (input.archive.source.internal) return this.importInternal(input, actor);
    if (input.into !== undefined) return this.importInto(input, actor);
    const { archive } = input;
    const notes: string[] = [];
    const source = archive.project;
    const name = input.name ?? str(source.name);
    if (!name) throw invalid('the archived project has no name');
    const repos = this.planRepos(archive, input.remotes ?? {}, notes);
    const hosts = await this.planHosts(repos, notes);
    const { projects } = this.opts.db.repos;
    const prefixFree = (p: string) => !projects.list().some((x) => x.key_prefix === p);
    if (input.key_prefix && !prefixFree(input.key_prefix)) {
      throw HttpError.conflict(`key prefix ${input.key_prefix} is already used by another project`);
    }
    const keyPrefix =
      input.key_prefix ?? (prefixFree(archive.source.key_prefix) ? archive.source.key_prefix : undefined);
    if (!input.key_prefix && !keyPrefix) {
      notes.push(`key prefix ${archive.source.key_prefix} is taken here: task keys get the new project's prefix`);
    }
    const mcpTaken = archive.entities.mcp_servers
      .map((m) => str(m.name))
      .filter((n): n is string => Boolean(n) && this.opts.db.repos.mcpCatalog.get(n as string) !== undefined);
    for (const n of mcpTaken) notes.push(`MCP server ${n} exists on this master: the archived one is not imported`);
    const counts = this.counts(archive, mcpTaken, repos);
    const missing = this.missing(archive);
    const gitProvider = input.git_provider ?? this.sameProvider(archive, repos, notes, missing.missing_refs);
    const histories = await this.planHistory(archive, repos, notes);
    const repoReport = repos.map((r) => ({
      name: r.input.name,
      role: r.input.role,
      action: r.action,
      remote: r.input.remote ?? null,
      ...(histories.has(r.input.name) ? { history: true } : {}),
    }));
    checkRows(archive);
    this.config.checkImported(layerOf(source));
    // The archived git provider that is not here yet (VM-1544) stays the project's: the project needs it (runs held, one
    // inbox item) until the integration exists and `move-git` onto it connects the repos.
    const pendingProvider = input.git_provider ? undefined : missing.missing_refs.git_providers?.[0];
    if (input.dry_run) {
      const git = pendingProvider ? undefined : this.newProjectGit(gitProvider);
      const tracker = this.opts.tracker?.hasTrackerWith(layerOf(source));
      for (const r of repos) {
        const host = hosts.get(r.input.name);
        const waiting = !host && pendingProvider !== undefined;
        notes.push(...repoModes(r, host?.git ?? git, waiting, { tracker }).notes);
      }
      return { dry_run: true, project: null, counts, repos: repoReport, ...missing, notes, ...partsOf(archive) };
    }

    const kind = source.kind === 'workshop' ? 'workshop' : 'product';
    const created = await this.opts.projects.create(
      {
        name,
        description: str(source.description) ?? '',
        kind,
        ...(keyPrefix ? { key_prefix: keyPrefix } : {}),
        ...(gitProvider ? { git_provider: gitProvider } : {}),
        repos: repos.map((r) => r.input),
      },
      actor,
      {
        trusted: true,
        ...(histories.size
          ? {
              history: new Map(
                [...histories].map(([name, bundle]) => [
                  name,
                  (cloneUrl: string, git: GitProvider) => this.opts.history!.push(bundle, cloneUrl, git),
                ]),
              ),
            }
          : {}),
      },
    );
    try {
      this.atomic(() => this.fill(created, archive, mcpTaken, repos, notes, actor));
    } catch (err) {
      // The rows are rolled back; the empty project goes too (repos it provisioned stay on the provider).
      projects.delete(created.id);
      throw invalid(`the archive could not be imported: ${(err as Error).message}`);
    }
    const git = this.opts.gitFor?.forProject(created.id);
    const tracker = this.opts.tracker?.hasTracker(created.id);
    for (const r of repos) {
      let row = this.opts.db.repos.repos.getByName(created.id, r.input.name);
      if (!row) continue;
      const host = hosts.get(row.name);
      if (host && host.git !== git) {
        const own = { host: host.name, provider_access: true, remote_trusted: true };
        row = this.opts.db.repos.repos.update(row.id, own) ?? row;
      }
      const waiting = !host && pendingProvider !== undefined;
      const modes = repoModes(r, host?.git ?? git, waiting, { access: row.provider_access, tracker });
      notes.push(...modes.notes);
      const later = { ...r.pending, ...modes.set };
      if (Object.keys(later).length) this.opts.db.repos.repos.update(row.id, later);
    }
    if (pendingProvider) projects.update(created.id, { git_provider: pendingProvider });
    for (const r of repoReport) {
      const row = this.opts.db.repos.repos.getByName(created.id, r.name);
      r.remote = row?.remote || null;
    }
    const project = projects.get(created.id) ?? created;
    this.opts.events?.publish({
      type: 'project.imported',
      project_id: project.id,
      actor,
      summary: `project ${project.name} imported from ${archive.source.slug} (VibeMachine ${archive.source.version})`,
      data: { from: archive.source.slug, source_version: archive.source.version, counts },
    });
    return { dry_run: false, project, counts, repos: repoReport, ...missing, notes, ...partsOf(archive) };
  }

  /**
   * An archive of the internal project (task VM-1542: the global controller's workspace) fills this master's internal
   * project, created on first use, instead of becoming a new project: its rows are added (task numbers after the ones
   * there), its config and definition of done replace the ones there, and the archived workspace history replaces the
   * branches and tags of the internal workspace repo (a fresh master's holds only the template seed). Other repos have
   * no place there and are skipped. Rows whose unique name or key the internal project already uses refuse the import
   * (409) before anything changes.
   */
  private async importInternal(input: ProjectImportInput, actor: string): Promise<ProjectImportResult> {
    const { archive } = input;
    const given = (['name', 'key_prefix', 'git_provider', 'remotes'] as const).filter((k) => input[k] !== undefined);
    if (given.length) {
      throw invalid(
        `an archive of the internal project goes into this master's internal project: ${given.join(', ')} cannot be set`,
      );
    }
    const internal = this.opts.internal;
    if (!internal) throw HttpError.conflict('this master has no global controller to import the internal project into');
    const notes: string[] = [];
    checkRows(archive);
    this.config.checkImported(layerOf(archive.project));
    const existing = internal.current();
    if (existing) this.checkClashes(existing.id, archive);
    const mcpTaken = archive.entities.mcp_servers
      .map((m) => str(m.name))
      .filter((n): n is string => Boolean(n) && this.opts.db.repos.mcpCatalog.get(n as string) !== undefined);
    for (const n of mcpTaken) notes.push(`MCP server ${n} exists on this master: the archived one is not imported`);
    const counts = this.counts(archive, mcpTaken, []);
    const missing = this.missing(archive);

    const workspace = archive.entities.repos.find((r) => r.role === 'workspace');
    let bundle: ProjectArchiveBundle | undefined;
    for (const b of archive.git_bundles ?? []) {
      if (!archive.entities.repos.some((r) => r.name === b.repo)) {
        throw invalid(`git_bundles: the archive has no repo ${b.repo}`);
      }
      if (b.repo !== workspace?.name) continue;
      if (!this.opts.history) {
        notes.push(`repo ${b.repo}: this master cannot push archived history; the workspace stays as it is`);
        continue;
      }
      await this.opts.history.verify(b);
      bundle = b;
    }
    const currentRemote = () =>
      (existing && this.opts.db.repos.repos.list(existing.id).find((r) => r.role === 'workspace')?.remote) || null;
    const repoReport: ProjectImportResult['repos'] = archive.entities.repos.map((r) => {
      const role = r.role === 'code' || r.role === 'reference' ? r.role : 'workspace';
      if (r !== workspace) {
        notes.push(`repo ${String(r.name)}: the global controller keeps only its workspace; not imported`);
        return { name: String(r.name), role, action: 'skipped' as const, remote: str(r.remote) ?? null };
      }
      return {
        name: String(r.name),
        role,
        action: 'internal' as const,
        remote: currentRemote(),
        ...(bundle ? { history: true } : {}),
      };
    });
    if (bundle)
      notes.push(`the global controller's workspace here takes the archived history (its branches are replaced)`);
    if (input.dry_run)
      return { dry_run: true, project: null, counts, repos: repoReport, ...missing, notes, ...partsOf(archive) };

    const project = await internal.ensure();
    // A clash created meanwhile (first use between the check and now) still refuses before anything changes.
    if (!existing) this.checkClashes(project.id, archive);
    const ws = this.opts.db.repos.repos.list(project.id).find((r) => r.role === 'workspace');
    const report = repoReport.find((r) => r.action === 'internal');
    if (report) report.remote = ws?.remote || null;
    if (bundle) {
      if (!ws?.remote || !this.opts.gitFor) {
        notes.push("no git provider hosts the global controller's workspace here: the archived history is not pushed");
        if (report) delete report.history;
      } else {
        await this.opts.history!.push(bundle, ws.remote, this.opts.gitFor.forProject(project.id), { force: true });
      }
    }
    const counter =
      (
        this.opts.db.db
          .select({ n: t.projects.task_counter })
          .from(t.projects)
          .where(eq(t.projects.id, project.id))
          .get() as { n: number } | undefined
      )?.n ?? 0;
    const seqOffset = counter;
    if (seqOffset && archive.entities.tasks.length) {
      notes.push(
        `task numbers continue after the ${seqOffset} already here (archived N becomes ${project.key_prefix}-(N+${seqOffset}))`,
      );
    }
    try {
      this.atomic(() => this.fill(project, archive, mcpTaken, [], notes, actor, { internal: true, seqOffset }));
    } catch (err) {
      throw invalid(`the archive could not be imported: ${(err as Error).message}`);
    }
    const updated = this.opts.db.repos.projects.get(project.id) ?? project;
    this.opts.events?.publish({
      type: 'project.imported',
      project_id: project.id,
      actor,
      summary: `the global controller's workspace imported from VibeMachine ${archive.source.version}`,
      data: { from: archive.source.slug, source_version: archive.source.version, counts, internal: true },
    });
    return { dry_run: false, project: updated, counts, repos: repoReport, ...missing, notes, ...partsOf(archive) };
  }

  /**
   * Into an existing project (task VM-1487): its repos stay (archived repos and their history are not imported); the
   * archived config merges into its config (the archive wins per key) or, with `settings: replace`, replaces it — only
   * when the archive holds `settings`; rows whose name or key the project has (prompts, skills, runbooks, pipelines,
   * automations, schedules, lanes, milestones) are kept as they are; tasks and memory with a title it has are skipped
   * (links to them point at its own); the rest is added with new ids, task numbers after its own. A dry run reports
   * exactly that (`changes`).
   */
  private async importInto(input: ProjectImportInput, actor: string): Promise<ProjectImportResult> {
    const { archive } = input;
    const given = (['name', 'key_prefix', 'git_provider', 'remotes'] as const).filter((k) => input[k] !== undefined);
    if (given.length) throw invalid(`an import into an existing project takes no ${given.join(', ')}`);
    const project = this.opts.db.repos.projects.resolve(input.into!);
    if (!project) throw HttpError.notFound(`project ${input.into} not found`);
    if (project.internal) throw HttpError.conflict("the global controller's project takes only its own archive");
    checkRows(archive);
    const notes: string[] = [];
    const mcpTaken = archive.entities.mcp_servers
      .map((m) => str(m.name))
      .filter((n): n is string => Boolean(n) && this.opts.db.repos.mcpCatalog.get(n as string) !== undefined);
    for (const n of mcpTaken) notes.push(`MCP server ${n} exists on this master: the archived one is not imported`);
    const { skip, skipped } = this.existingRows(project, archive);
    const counts = this.counts(archive, mcpTaken, []);
    for (const [entity, n] of Object.entries(skipped)) counts[entity] = Math.max(0, (counts[entity] ?? 0) - n);
    counts.repos = 0;
    counts.git_links = 0;
    const missing = this.missing(archive);
    for (const [entity, n] of Object.entries(skipped)) {
      if (n)
        notes.push(
          `${n} ${entity.replace(/_/g, ' ')} already in ${project.slug} (same name, key or title): kept as they are`,
        );
    }
    if (archive.entities.repos.length)
      notes.push(`${project.slug} keeps its own repos: the archived ones are not imported`);
    if (archive.git_bundles?.length)
      notes.push('the archived repo history is not pushed (the project keeps its repos)');

    // Settings: merge or replace, only when the archive holds them.
    const withSettings = !archive.parts || archive.parts.includes('settings');
    const current = (project.config_overrides ?? {}) as Record<string, unknown>;
    const archived = (archive.project.config_overrides as Record<string, unknown> | null) ?? {};
    const mode = input.settings ?? 'merge';
    const config = withSettings ? (mode === 'replace' ? archived : deepMerge(current, archived)) : undefined;
    if (config) this.config.checkImported(config as JsonObject);
    const archivedDod = str(archive.project.definition_of_done);
    const dod =
      withSettings && (mode === 'replace' || archivedDod) && (archivedDod ?? '') !== (project.definition_of_done ?? '')
        ? (archivedDod ?? '')
        : undefined;
    const changes = {
      config: config ? configChanges(current, config) : [],
      definition_of_done: dod !== undefined,
      skipped,
    };
    const repoReport: ProjectImportResult['repos'] = archive.entities.repos.map((r) => ({
      name: String(r.name),
      role: r.role === 'code' || r.role === 'reference' ? r.role : 'workspace',
      action: 'skipped',
      remote: this.opts.db.repos.repos.getByName(project.id, String(r.name))?.remote || null,
    }));
    const base = {
      counts,
      repos: repoReport,
      ...missing,
      notes,
      changes,
      ...(archive.parts ? { parts: archive.parts } : {}),
    };
    if (input.dry_run) return { dry_run: true, project: null, ...base };

    const counter =
      (
        this.opts.db.db
          .select({ n: t.projects.task_counter })
          .from(t.projects)
          .where(eq(t.projects.id, project.id))
          .get() as { n: number } | undefined
      )?.n ?? 0;
    try {
      this.atomic(() =>
        this.fill(project, archive, mcpTaken, [], notes, actor, {
          seqOffset: counter,
          skip,
          ...(config && changes.config.length ? { config } : {}),
          ...(dod !== undefined ? { definitionOfDone: dod } : {}),
        }),
      );
    } catch (err) {
      throw invalid(`the archive could not be imported: ${(err as Error).message}`);
    }
    const updated = this.opts.db.repos.projects.get(project.id) ?? project;
    this.opts.events?.publish({
      type: 'project.imported',
      project_id: project.id,
      actor,
      summary: `${archive.source.slug} imported into ${project.name} (VibeMachine ${archive.source.version})`,
      data: { from: archive.source.slug, source_version: archive.source.version, counts, into: true },
    });
    return { dry_run: false, project: updated, ...base };
  }

  /**
   * Archived rows the project already has (VM-1487): named rows by name, lanes and milestones by key, tasks by title,
   * memory by kind and title (case and spacing ignored). Maps each archived id (and task key) to the project's row.
   */
  private existingRows(
    project: Project,
    archive: ProjectArchive,
  ): { skip: Map<string, string>; skipped: Record<string, number> } {
    const { db } = this.opts.db;
    const skip = new Map<string, string>();
    const skipped: Record<string, number> = {};
    const norm = (v: unknown) =>
      String(v ?? '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
    const rowsOf = (table: SQLiteTable) =>
      db
        .select()
        .from(table)
        .where(eq((table as unknown as typeof t.tasks).project_id, project.id))
        .all() as Row[];
    const match = (entity: ProjectArchiveEntity, table: SQLiteTable, keyOf: (r: Row) => string) => {
      const there = new Map(rowsOf(table).map((r) => [keyOf(r), r]));
      for (const r of archive.entities[entity]) {
        const hit = there.get(keyOf(r));
        if (!hit || typeof r.id !== 'string') continue;
        skip.set(r.id, hit.id as string);
        if (entity === 'tasks' && typeof r.key === 'string') skip.set(r.key, hit.id as string);
        skipped[entity] = (skipped[entity] ?? 0) + 1;
      }
    };
    match('milestones', t.milestones, (r) => String(r.key));
    match('lanes', t.lanes, (r) => String(r.key));
    for (const [entity, table] of [
      ['prompts', t.prompts],
      ['skills', t.skills],
      ['runbooks', t.runbooks],
      ['pipelines', t.pipelines],
      ['automations', t.automations],
      ['schedules', t.schedules],
    ] as const) {
      match(entity, table, (r) => String(r.name));
    }
    match('tasks', t.tasks, (r) => norm(r.title));
    match('memories', t.memories, (r) => `${String(r.kind)}:${norm(r.title)}`);
    return { skip, skipped };
  }

  /** 409 naming the archived rows whose unique name or key the project already uses (VM-1542). */
  private checkClashes(projectId: string, archive: ProjectArchive): void {
    const { db } = this.opts.db;
    const clashes: string[] = [];
    for (const [entity, u] of Object.entries(UNIQUE_NAMES) as [
      ProjectArchiveEntity,
      { table: SQLiteTable; column: 'name' | 'key' },
    ][]) {
      const rows = db
        .select()
        .from(u.table)
        .where(eq((u.table as unknown as typeof t.tasks).project_id, projectId))
        .all() as Row[];
      const taken = new Set(rows.map((r) => r[u.column]));
      for (const r of archive.entities[entity])
        if (taken.has(r[u.column])) clashes.push(`${entity} ${String(r[u.column])}`);
    }
    if (clashes.length) {
      throw HttpError.conflict(
        `the global controller here already has ${clashes.join(', ')}: import its workspace into a fresh master, or ` +
          'remove those first',
        { reason: 'internal_clash', clashes },
      );
    }
  }

  /**
   * The archive's git bundles (task VM-774) per repo that gets one: only repos provisioned here take history (a linked
   * remote has its own); every bundle is verified, on a dry run too.
   */
  private async planHistory(
    archive: ProjectArchive,
    repos: PlannedRepo[],
    notes: string[],
  ): Promise<Map<string, ProjectArchiveBundle>> {
    const out = new Map<string, ProjectArchiveBundle>();
    for (const bundle of archive.git_bundles ?? []) {
      const repo = repos.find((r) => r.input.name === bundle.repo);
      if (!repo) throw invalid(`git_bundles: the archive has no repo ${bundle.repo}`);
      if (repo.action !== 'provisioned') {
        notes.push(`repo ${bundle.repo}: the archived history is not pushed (the repo stays linked to its remote)`);
        continue;
      }
      if (!this.opts.history) {
        notes.push(`repo ${bundle.repo}: this master cannot push archived history; the repo starts from the template`);
        continue;
      }
      await this.opts.history.verify(bundle);
      out.set(bundle.repo, bundle);
    }
    for (const r of repos) {
      if (r.action === 'provisioned' && archive.options.repos && !out.has(r.input.name)) {
        if (!(archive.git_bundles ?? []).some((b) => b.repo === r.input.name)) {
          notes.push(`repo ${r.input.name}: no history in the archive (it was empty); it starts from the template`);
        }
      }
    }
    return out;
  }

  /**
   * The provider of a project whose repos an external git provider hosted (task VM-1519): the integration of the same
   * name here, so its repos keep provider access (tokens, merges, issues). None of that name: the repos stay linked by
   * URL and the result names the missing provider.
   */
  private sameProvider(
    archive: ProjectArchive,
    repos: PlannedRepo[],
    notes: string[],
    missingRefs: ProjectImportResult['missing_refs'],
  ): string | undefined {
    const { git_provider: name, git_provider_kind: recorded } = archive.source;
    // An older archive records no kind (VM-1545): only the provider named `builtin` was the built-in git.
    const kind = recorded ?? (name === BUILTIN_KIND ? BUILTIN_KIND : 'kind not recorded');
    if (!name || kind === BUILTIN_KIND || kind === 'none' || name === 'none') return undefined;
    const kept = repos.filter((r) => r.action === 'kept' && r.row.provider_access === true);
    if (!kept.length) return undefined;
    if (recorded == null) {
      notes.push(
        `older archive: ${kept.map((r) => r.input.name).join(', ')} ${kept.length > 1 ? 'were' : 'was'} hosted by ` +
          `${name}, not the built-in git: connected again by URL, not moved here (--remote <repo>=<url> links elsewhere)`,
      );
    }
    // Never the new project's host, not even pending (VM-3178): a limited integration's credential is not for it.
    const closed = this.opts.gitProviders?.closedToNewProjects?.(name);
    if (closed) {
      notes.push(
        `git integration ${name} ${closed} here: its repos are linked by URL only; ` +
          `${closed === 'is disabled' ? 'enable it' : 'allow the new project on it'} (Settings › Integrations), then ` +
          `connect the repos (vibem project move-git <project> --to ${name})`,
      );
      return undefined;
    }
    if (this.opts.gitProviders?.get(name)) {
      notes.push(`git provider ${name} (${kind}): its repos are connected again with the provider of that name here`);
      return name;
    }
    missingRefs.git_providers = [name];
    notes.push(
      `git provider ${name} (${kind}) is not on this master: its repos are linked by URL only and its runs wait; add ` +
        `the integration (Settings › Integrations), then connect the repos (vibem project move-git <project> --to ${name})`,
    );
    return undefined;
  }

  /** The git provider a new project gets (`name`, else the master's default); none when this master cannot say. */
  private newProjectGit(name: string | undefined): ModeProvider | undefined {
    try {
      return this.opts.gitFor?.forNewProject?.(name).git;
    } catch {
      return undefined;
    }
  }

  /**
   * The git integrations here for archived repos on a host of their own (VM-3117), by repo name: the one of the same
   * name when a new project may use it and it hosts the remote. Else the repo keeps its URL only, and a note says why.
   */
  private async planHosts(
    repos: readonly PlannedRepo[],
    notes: string[],
  ): Promise<Map<string, { name: string; git: GitProvider }>> {
    const out = new Map<string, { name: string; git: GitProvider }>();
    for (const { row, input, action } of repos) {
      const name = str(row.host);
      if (!name || action !== 'kept' || !input.remote || row.provider_access !== true) continue;
      let why = 'this master has no git integrations';
      try {
        const host = await this.opts.host?.(name, NEW_PROJECT);
        if (host && (await providerHosts(host.git, input.remote))) {
          out.set(input.name, host);
          continue;
        }
        if (host) why = 'it does not host the remote here';
      } catch (err) {
        why = (err as Error).message;
      }
      notes.push(
        `repo ${input.name}: its git integration ${name} cannot be used (${why}); the repo is linked by its URL only, ` +
          'add a credential or remove it and add it again with a host',
      );
    }
    return out;
  }

  /** Re-links the archived repos (see the file comment). */
  private planRepos(archive: ProjectArchive, remotes: Record<string, string>, notes: string[]): PlannedRepo[] {
    const rows = archive.entities.repos;
    for (const n of Object.keys(remotes)) {
      if (!rows.some((r) => r.name === n)) throw invalid(`remotes: the archive has no repo ${n}`);
    }
    const secrets = this.opts.secrets;
    return rows.map((row) => {
      const name = str(row.name);
      const role = row.role;
      if (!name || (role !== 'workspace' && role !== 'code' && role !== 'reference')) {
        throw invalid('a repo row needs a name and a role (workspace, code or reference)');
      }
      const remote = str(row.remote) ?? '';
      const override = remotes[name];
      let action: PlannedRepo['action'];
      if (override !== undefined) action = 'remote';
      else if (provisionedOnImport(row, archive.source.git_provider, archive.source.git_provider_kind)) {
        action = 'provisioned';
      } else action = 'kept';
      const target = action === 'remote' ? override : action === 'kept' ? remote : undefined;
      let credential = str(row.credential) ?? null;
      let pendingCredential: string | undefined;
      if (credential && (!target || (secrets && !secrets.get(credential)))) {
        // Missing here (VM-1517): set on the repo after the import, so the project needs it and its runs wait.
        if (target) pendingCredential = credential;
        notes.push(
          target
            ? `repo ${name}: credential ${credential} is not in this vault; its runs wait until it is added`
            : `repo ${name}: credential ${credential} dropped (the repo is provisioned here)`,
        );
        credential = null;
      }
      const all = (row.mirrors as RepoMirror[] | null) ?? [];
      const mirrors = all.filter((m) => !m.credential || !secrets || secrets.get(m.credential));
      for (const m of all.filter((x) => !mirrors.includes(x))) {
        notes.push(`repo ${name}: mirror ${m.name} needs secret ${m.credential}, not in this vault; runs wait for it`);
      }
      const input: PlannedRepo['input'] = {
        name,
        role,
        ...(target ? { remote: target } : {}),
        ...(role !== 'workspace' && str(row.path) ? { path: str(row.path) as string } : {}),
        ...optional(row, 'default_branch', 'agent_branch_pattern', 'merge_to'),
        ...(typeof row.readonly === 'boolean' ? { readonly: row.readonly } : {}),
        ...(Array.isArray(row.push_allow) ? { push_allow: row.push_allow as string[] } : {}),
        ...(Array.isArray(row.push_deny) ? { push_deny: row.push_deny as string[] } : {}),
        ...(credential ? { credential } : {}),
        ...(mirrors.length ? { mirrors } : {}),
      };
      const pending =
        pendingCredential || mirrors.length !== all.length
          ? { ...(pendingCredential ? { credential: pendingCredential } : {}), mirrors: all }
          : undefined;
      return { row, input, action, ...(pending ? { pending } : {}) };
    });
  }

  /** Writes the archived rows into the created project (inside the caller's transaction). */
  private fill(
    project: Project,
    archive: ProjectArchive,
    mcpTaken: string[],
    repos: PlannedRepo[],
    notes: string[],
    actor: string,
    into: {
      internal?: boolean;
      seqOffset?: number;
      /** Import into an existing project (VM-1487): archived id/key → the project's row that stands for it. */
      skip?: ReadonlyMap<string, string>;
      /** Its config and definition of done after the import (undefined = unchanged). */
      config?: Record<string, unknown>;
      definitionOfDone?: string;
    } = {},
  ): void {
    const skip = into.skip;
    const existingProject = into.internal || skip !== undefined;
    const { db } = this.opts.db;
    const e = archive.entities;
    const ids = new Map<string, string>();
    ids.set(archive.source.project_id, project.id);
    const targetRepos = this.opts.db.repos.repos.list(project.id);
    for (const r of e.repos) {
      // The internal project's workspace is the archived workspace, whatever its name (VM-1542).
      const row =
        targetRepos.find((x) => x.name === r.name) ??
        (into.internal && r.role === 'workspace' ? targetRepos.find((x) => x.role === 'workspace') : undefined);
      if (row && typeof r.id === 'string') ids.set(r.id, row.id);
    }
    for (const entity of WITH_ID) {
      for (const row of e[entity]) {
        if (typeof row.id === 'string') ids.set(row.id, skip?.get(row.id) ?? this.opts.newId());
      }
    }
    // Task keys follow the new prefix with the archived numbers (after the tasks already there, VM-1542).
    const offset = into.seqOffset ?? 0;
    let maxSeq = 0;
    // Into an existing project (VM-1487) the added tasks take the next numbers there, in their archived order.
    const added = skip
      ? new Map(
          e.tasks
            .filter((r) => !(typeof r.key === 'string' && skip.has(r.key)))
            .sort((x, y) => Number(x.seq) - Number(y.seq))
            .map((r, i) => [r, offset + i + 1] as const),
        )
      : undefined;
    const seqOf = (r: Row) => added?.get(r) ?? Number(r.seq) + offset;
    for (const task of e.tasks) {
      const existing = typeof task.key === 'string' ? skip?.get(task.key) : undefined;
      if (existing) {
        ids.set(task.key as string, existing);
        continue;
      }
      const seq = seqOf(task);
      maxSeq = Math.max(maxSeq, seq);
      if (typeof task.key === 'string') ids.set(task.key, formatTaskKey(project.key_prefix, seq));
    }
    const newIds = new Set(ids.values());
    const known = (v: unknown) => (typeof v === 'string' && newIds.has(v) ? v : null);
    const map = <T>(v: T): T => remap(v, ids);

    let reset = 0;
    let unblocked = 0;
    const rows: Partial<Record<ProjectArchiveEntity, Row[]>> = {
      milestones: e.milestones.map((r) => ({ ...map(r), project_id: project.id })),
      tasks: e.tasks.map((r) => {
        const m = map(r);
        let status = m.status;
        let waiting = m.waiting_on;
        if (status === 'in_progress') {
          status = 'ready';
          reset++;
        } else if (status === 'waiting') {
          status = 'blocked';
          waiting = null;
          unblocked++;
        }
        return {
          ...m,
          project_id: project.id,
          ...(offset || added ? { seq: seqOf(r) } : {}),
          status,
          waiting_on: waiting,
          milestone_id: known(m.milestone_id),
          parent_id: known(m.parent_id),
          for_task_id: known(m.for_task_id),
          duplicate_of: known(m.duplicate_of),
          depends_on: ((m.depends_on as unknown[] | null) ?? []).filter((d) => known(d) !== null),
        };
      }),
      lanes: e.lanes.map((r) => {
        const m = map(r);
        return { ...m, project_id: project.id, decision_id: known(m.decision_id) };
      }),
      memories: e.memories.map((r) => {
        const m = map(r);
        return {
          ...m,
          project_id: project.id,
          superseded_by: known(m.superseded_by),
          superseded_at: known(m.superseded_by) ? (m.superseded_at ?? null) : null,
          // VM-1595 links (older archives have none).
          lane_id: known(m.lane_id),
          until_task_id: known(m.until_task_id),
        };
      }),
      prompts: e.prompts.map((r) => ({ ...map(r), scope: 'project', project_id: project.id })),
      prompt_versions: e.prompt_versions.map((r) => map(r)),
      skills: e.skills.map((r) => ({ ...map(r), project_id: project.id })),
      mcp_servers: e.mcp_servers
        .filter((r) => !mcpTaken.includes(r.name as string))
        .map((r) => ({ ...map(r), scope: 'project', project_id: project.id })),
      automations: e.automations.map((r) => ({ ...map(r), project_id: project.id })),
      runbooks: e.runbooks.map((r) => {
        const m = map(r);
        const run = known(m.last_run_id);
        return { ...m, project_id: project.id, last_run_id: run, last_run_at: run ? m.last_run_at : null };
      }),
      schedules: e.schedules.map((r) => ({ ...map(r), ...NEVER_FIRED, project_id: project.id })),
      pause_points: e.pause_points.map((r) => ({ ...map(r), project_id: project.id })),
      task_notes: e.task_notes
        .map((r) => {
          const m = map(r);
          return { ...m, project_id: project.id, task_id: known(m.task_id), run_id: known(m.run_id) };
        })
        .filter((r) => r.task_id !== null),
      // An imported pipeline does not fire on its own until the owner turns it on (a copy next to its source would
      // deploy twice); manual starts work. Switched off below, as a version of its own (VM-2248).
      pipelines: e.pipelines.map((r) => ({ ...map(r), project_id: project.id })),
      followups: importableFollowups(e).map((r) => {
        const m = map(r);
        const [, kind, ref, env] = FOLLOWUP_WHEN_PATTERN.exec(str(r.when) ?? '') ?? [];
        const when = kind && ref ? `${kind}:${ids.get(ref) ?? ref}${env ? `@${env}` : ''}` : m.when;
        // An archive from before VM-2376 has only the pipeline's name.
        const named = m.pipeline_id ?? map(e.pipelines.find((p) => m.kind === 'deployed' && p.name === m.env)?.id);
        return { ...m, project_id: project.id, when, pipeline_id: known(named) };
      }),
      git_links: importableLinks(e, repos).map((r) => {
        const m = map(r);
        return {
          ...m,
          project_id: project.id,
          run_id: known(m.run_id),
          task_ids: ((m.task_ids as unknown[] | null) ?? []).filter((d) => known(d) !== null),
        };
      }),
      // An existing project keeps its own versions: the archived project's would hide those of the same number (VM-2248).
      history: e.history
        .filter((r) => !existingProject || r.entity !== 'project')
        .map((r) => ({ ...map(r), project_id: project.id, event_seq: null })),
      runs: e.runs.map((r) => {
        const { transcript, ...m } = map(r);
        const entries = Array.isArray(transcript) ? (transcript as TranscriptEntry[]) : [];
        return {
          ...m,
          project_id: project.id,
          node_id: null,
          account_id: null,
          session_ref: null,
          lane_id: known(m.lane_id),
          status: m.status === 'idle' ? 'stopped' : m.status,
          transcript_ref: entries.length && this.opts.transcripts ? this.opts.transcripts.ref(m.id as string) : null,
          transcript: entries,
        };
      }),
    };
    const enabled = e.pipelines.filter((r) => r.enabled !== false).map((r) => String(r.name));
    if (enabled.length) {
      notes.push(
        `pipeline(s) ${enabled.join(', ')} arrive disabled: check their secrets and targets, then enable them ` +
          `(vibem pipeline set <name> --enable); manual starts work meanwhile`,
      );
    }
    const droppedFollowups = e.followups.length - (rows.followups?.length ?? 0);
    if (droppedFollowups) {
      notes.push(
        `${droppedFollowups} follow-up(s) dropped: they wait for an inbox item or task that stays on the source`,
      );
    }
    const droppedLinks = e.git_links.length - (rows.git_links?.length ?? 0);
    if (droppedLinks) {
      notes.push(`${droppedLinks} pull request/issue link(s) dropped: their repos are provisioned anew or moved`);
    }
    if (reset) notes.push(`${reset} in-progress task(s) set back to ready (their runs stay on the source)`);
    if (unblocked) notes.push(`${unblocked} waiting task(s) set to blocked (their inbox items stay on the source)`);

    if (skip?.size) {
      // Rows the project has already stay out, with what hangs on them (VM-1487).
      const there = new Set(skip.values());
      for (const [entity, list] of Object.entries(rows) as [ProjectArchiveEntity, Row[]][]) {
        rows[entity] = list.filter(
          (r) =>
            !there.has(r.id as string) &&
            !there.has(r.prompt_id as string) &&
            !(entity !== 'tasks' && there.has(r.task_id as string)) &&
            !(entity === 'history' && (there.has(r.entity_id as string) || r.entity_id === project.id)),
        );
      }
    }
    // The archived versions of the project take the place of its creation here (VM-2248).
    if (!existingProject && rows.history?.some((r) => r.entity === 'project')) {
      db.delete(t.entityHistory)
        .where(and(eq(t.entityHistory.entity, 'project'), eq(t.entityHistory.entity_id, project.id)))
        .run();
    }
    const insert = (entity: ProjectArchiveEntity, list: Row[]) => {
      const table = TABLES[entity];
      if (!table || list.length === 0) return;
      const columns = Object.keys(getTableColumns(table));
      for (const row of list) {
        const values = Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]]));
        if (entity === 'history') delete values.seq;
        db.insert(table).values(values).run();
      }
    };
    // Tasks first without their links to each other (self references), then the links.
    const taskRows = rows.tasks ?? [];
    insert('milestones', rows.milestones ?? []);
    insert(
      'tasks',
      taskRows.map((r) => ({ ...r, parent_id: null, for_task_id: null, duplicate_of: null })),
    );
    for (const r of taskRows) {
      if (r.parent_id || r.for_task_id || r.duplicate_of) {
        db.update(t.tasks)
          .set({
            parent_id: r.parent_id as string | null,
            for_task_id: r.for_task_id as string | null,
            duplicate_of: (r.duplicate_of as string | null | undefined) ?? null,
          })
          .where(eq(t.tasks.id, r.id as string))
          .run();
      }
    }
    insert('runs', rows.runs ?? []);
    const memoryRows = rows.memories ?? [];
    insert(
      'memories',
      memoryRows.map((r) => ({ ...r, superseded_by: null })),
    );
    for (const r of memoryRows) {
      if (r.superseded_by) {
        db.update(t.memories)
          .set({ superseded_by: r.superseded_by as string })
          .where(eq(t.memories.id, r.id as string))
          .run();
      }
    }
    for (const entity of [
      'lanes',
      'prompts',
      'prompt_versions',
      'skills',
      'mcp_servers',
      'automations',
      'runbooks',
      'schedules',
      'pause_points',
      'task_notes',
      'pipelines',
      'followups',
      'git_links',
      'history',
    ] as const) {
      insert(entity, rows[entity] ?? []);
    }

    for (const p of rows.pipelines ?? []) {
      if (p.enabled !== false) this.opts.db.repos.pipelines.update(p.id as string, { enabled: false });
    }

    // Project fields the create call does not take; the counter keeps the archived numbers free.
    const source = archive.project;
    if (existingProject) {
      // An existing project keeps its own name, status and priority (the internal one: config and definition of done
      // come along; another one: as planned, VM-1487).
      const counter = (
        db.select({ n: t.projects.task_counter }).from(t.projects).where(eq(t.projects.id, project.id)).get() as
          { n: number } | undefined
      )?.n;
      const config = into.internal
        ? map((source.config_overrides as Record<string, unknown> | null) ?? {})
        : into.config && map(into.config);
      const dod = into.internal ? (str(source.definition_of_done) ?? '') : into.definitionOfDone;
      db.update(t.projects)
        .set({
          task_counter: Math.max(maxSeq, counter ?? 0, into.internal ? offset + (Number(source.task_counter) || 0) : 0),
        })
        .where(eq(t.projects.id, project.id))
        .run();
      if (config || dod !== undefined) {
        this.config.importProject(
          project,
          config as JsonObject | undefined,
          dod !== undefined ? { definition_of_done: dod } : {},
          actor,
        );
      }
    }
    const status = source.status === 'archived' || source.status === 'done' ? source.status : 'paused';
    if (source.status === 'active' && !existingProject) {
      notes.push('the project arrives paused: resume it when its repos are ready');
    }
    if (!existingProject) {
      // The imported settings are the version after the archived ones, so no number stands for two (VM-2248).
      const last = Math.max(
        0,
        ...(rows.history ?? []).filter((r) => r.entity === 'project').map((r) => Number(r.version) || 0),
      );
      db.update(t.projects)
        .set({
          ...(last ? { version: Math.max(last, Number(source.version) || 0) } : {}),
          task_counter: Math.max(maxSeq, Number(source.task_counter) || 0),
        })
        .where(eq(t.projects.id, project.id))
        .run();
      this.config.importProject(
        project,
        map(layerOf(source)),
        {
          status: status as Project['status'],
          priority: typeof source.priority === 'number' ? source.priority : 0,
          definition_of_done: str(source.definition_of_done) ?? '',
        },
        actor,
      );
    }

    // Transcripts go to the store and the search index (after the run rows exist).
    const store = this.opts.transcripts;
    if (store) {
      for (const r of rows.runs ?? []) {
        const entries = r.transcript as TranscriptEntry[];
        if (!entries.length) continue;
        store.append(r.id as string, entries);
        store.finalize(r.id as string);
        this.opts.db.repos.transcriptIndex.add(r.id as string, searchRows(entries), entries.at(-1)!.seq);
      }
    }
  }

  private counts(archive: ProjectArchive, mcpTaken: string[], repos: PlannedRepo[]): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [entity, list] of Object.entries(archive.entities) as [ProjectArchiveEntity, Row[]][]) {
      if (entity === 'artifacts') continue;
      out[entity] = entity === 'mcp_servers' ? list.length - mcpTaken.length : list.length;
    }
    const e = archive.entities;
    const taskIds = new Set(e.tasks.map((r) => r.id));
    out.task_notes = e.task_notes.filter((r) => taskIds.has(r.task_id)).length;
    out.followups = importableFollowups(e).length;
    out.git_links = importableLinks(e, repos).length;
    return out;
  }

  private missing(
    archive: ProjectArchive,
  ): Pick<ProjectImportResult, 'missing_secrets' | 'missing_secret_uses' | 'missing_refs'> {
    const secrets = this.opts.secrets;
    const { mcpCatalog, skills } = this.opts.db.repos;
    const missingSecrets = secrets ? archive.secrets.filter((s) => !secrets.get(s.name)) : [];
    return {
      missing_secrets: missingSecrets.map((s) => s.name),
      missing_secret_uses: missingSecrets,
      missing_refs: {
        mcp_servers: archive.refs.mcp_servers.filter((n) => mcpCatalog.get(n) === undefined),
        skills: archive.refs.skills.filter((n) => !skills.byName(null, n)),
      },
    };
  }
}

/**
 * Follow-ups that can wait here (VM-1541): `merged` / `deployed` ones whose task and awaited task are both in the
 * archive; an `answered` one waits for an inbox item, which stays on the source.
 */
function importableFollowups(e: ProjectArchive['entities']): Row[] {
  const taskIds = new Set(e.tasks.map((r) => r.id));
  return e.followups.filter(
    (r) => r.status === 'waiting' && r.kind !== 'answered' && taskIds.has(r.task_id) && taskIds.has(r.ref_id),
  );
}

/**
 * The pull request mode and issue sync of an archived repo here (VM-2245). Without the mode the next run's work would be
 * merged with no review, so it stays wherever it can work: on a repo that keeps its remote, and with a git provider that
 * is still missing (`waiting`: runs are held until it exists). Issue sync stays only with the same remote, like the issue
 * links: another repo's open issues would all become tasks. What cannot stay is named in a note. `access`: the git
 * provider here hosts the repo (unknown on a dry run: assumed). `tracker`: the project's issues come from an issue
 * tracker, so issue sync does not depend on the git provider (VM-2873).
 */
export function repoModes(
  repo: Pick<PlannedRepo, 'row' | 'input' | 'action'>,
  git: ModeProvider | undefined,
  waiting: boolean,
  { access = true, tracker = false }: { access?: boolean; tracker?: boolean | undefined } = {},
): { set: { integration?: 'pull_request'; issue_sync?: true }; notes: string[] } {
  const { row, input, action } = repo;
  const kept = action === 'kept';
  const refusal = (mode: { integration?: string; issue_sync?: boolean }): string | null => {
    if (action === 'provisioned') return 'the repo is provisioned anew';
    if (mode.issue_sync && !kept) return 'the repo has another remote';
    if (waiting && kept) return null;
    if (mode.issue_sync && tracker) return null;
    if (!git || !access) return 'no git provider here hosts the repo';
    try {
      checkIntegration({ ...mode, credential: row.credential, remote: input.remote }, git);
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  };
  const set: { integration?: 'pull_request'; issue_sync?: true } = {};
  const notes: string[] = [];
  if (row.integration === 'pull_request') {
    const why = refusal({ integration: 'pull_request' });
    if (why === null) set.integration = 'pull_request';
    else {
      notes.push(
        `repo ${input.name}: pull request mode is off here, finished work is merged directly (${why}); turn it on in ` +
          'the repo settings before you resume the project',
      );
    }
  }
  if (row.issue_sync === true) {
    const why = refusal({ issue_sync: true });
    if (why === null) set.issue_sync = true;
    else notes.push(`repo ${input.name}: issue sync is off here (${why})`);
  }
  return { set, notes };
}

/**
 * Pull request / issue links (VM-1541) of repos that stay linked to the same remote: without them the issue intake
 * would take every open issue of the repo again as new. A repo provisioned anew or given another remote has none of
 * those numbers.
 */
function importableLinks(e: ProjectArchive['entities'], repos: PlannedRepo[]): Row[] {
  const kept = new Set(repos.filter((r) => r.action === 'kept').map((r) => r.row.id));
  return e.git_links.filter((r) => kept.has(r.repo_id));
}

/** Every string equal to a key of `ids` is replaced (ids and task keys of the archive are unique strings). */
export function remap<T>(value: T, ids: ReadonlyMap<string, string>): T {
  if (typeof value === 'string') return (ids.get(value) ?? value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => remap(v, ids)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v, ids)])) as T;
  }
  return value;
}

/** Required columns (NOT NULL without a default) must be present in every row, before anything is created. */
function checkRows(archive: ProjectArchive): void {
  for (const [entity, table] of Object.entries(TABLES) as [ProjectArchiveEntity, SQLiteTable][]) {
    const required = Object.entries(getTableColumns(table))
      .filter(([name, c]) => c.notNull && !c.hasDefault && name !== 'project_id' && name !== 'seq')
      .map(([name]) => name);
    archive.entities[entity].forEach((row, i) => {
      const gone = required.filter((c) => row[c] === undefined || row[c] === null);
      if (gone.length) throw invalid(`${entity}[${i}] lacks ${gone.join(', ')}`);
    });
  }
}

/** The archived project's config layer ({} when it carries none). */
function layerOf(source: ProjectArchive['project']): JsonObject {
  return isPlain(source.config_overrides) ? (source.config_overrides as JsonObject) : {};
}

function invalid(message: string): HttpError {
  return new HttpError(400, 'validation_failed', message);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function optional(row: Row, ...keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.filter((k) => str(row[k])).map((k) => [k, row[k] as string]));
}

/** `base` with `over` laid on top, objects merged key by key (arrays and values replaced). */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isPlain(b) && isPlain(v) ? deepMerge(b, v) : v;
  }
  return out;
}

/** Changed config keys as `path: before → after` lines (VM-1487 preview), sorted. */
export function configChanges(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    // An unset side of an object is walked as empty: one line per leaf key (`workflow.max_dev_runs: (unset) → 3`).
    const ao = a === undefined && isPlain(b) ? {} : a;
    const bo = b === undefined && isPlain(a) ? {} : b;
    if (isPlain(ao) && isPlain(bo)) {
      for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) walk(ao[k], bo[k], path ? `${path}.${k}` : k);
      return;
    }
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    const show = (v: unknown) => (v === undefined ? '(unset)' : JSON.stringify(v));
    out.push(`${path}: ${show(a)} → ${show(b)}`);
  };
  walk(before, after, '');
  return out.sort();
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The archive's parts for the import result (VM-1487). */
function partsOf(archive: ProjectArchive): Pick<ProjectImportResult, 'parts'> {
  return archive.parts ? { parts: archive.parts } : {};
}
