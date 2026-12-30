/**
 * Builds (SPEC §17.47, task VM-3139): records of a project's packages, each a file artifact or a registry image. A run,
 * a controller or the owner records them; one per package and channel is recommended, and an installation says where a
 * build runs. The record outlives the file: its name, size and sha256 stay when retention removes the artifact.
 */
import type {
  ArtifactStore,
  Build,
  BuildCreate,
  BuildFacts,
  BuildInstall,
  BuildInstallCreate,
  BuildPatch,
  Project,
  Task,
} from '@vibem/shared';
import { BUILD_DEFAULT_CHANNEL } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { ArtifactRecord } from '../db/repositories/artifacts.js';
import { installKey, type BuildRow } from '../db/repositories/builds.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { readFacts } from './facts/index.js';

/** The image with its digest, also when the reference carries it (`name@sha256:…`). */
function imageOf(image: NonNullable<BuildCreate['image']>): { ref: string; digest: string | null } {
  const inRef = /@(sha256:[0-9a-f]{64})$/.exec(image.ref)?.[1];
  if (inRef && image.digest && inRef !== image.digest) {
    throw HttpError.badRequest('the image reference names another digest than `digest`');
  }
  return { ref: image.ref, digest: image.digest ?? inRef ?? null };
}

export class BuildService {
  constructor(
    private readonly opts: {
      db: MasterDatabase;
      events?: EventBus;
      /** Where the files are, to read their facts (VM-3141). */
      store?: ArtifactStore;
      log?: { warn(obj: object, msg: string): void };
    },
  ) {}

  private get repos() {
    return this.opts.db.repos;
  }

  /** The build, or 404; `own` confines the caller to its project. */
  load(id: string, own: string | null = null): BuildRow {
    const row = this.repos.builds.get(id);
    if (!row || (own !== null && row.project_id !== own)) throw HttpError.notFound('build not found');
    return row;
  }

  get(id: string, own: string | null = null): Build {
    return this.shape([this.load(id, own)])[0]!;
  }

  list(filter: { project_id?: string; package?: string }): Build[] {
    return this.shape(this.repos.builds.list(filter));
  }

  /** `pipelineRunId`: a pipeline step records it (VM-3142). */
  async create(
    project: Project,
    input: BuildCreate,
    actor: string,
    runId: string | null,
    pipelineRunId: string | null = null,
  ): Promise<Build> {
    const { repos } = this;
    const file = this.fileOf(project.id, input);
    input.tasks?.forEach((ref) => this.taskOf(project.id, ref));
    const facts = file ? await this.facts(file) : null;
    // Reading took a while: the file may be gone or recorded by another call meanwhile.
    const artifact = this.fileOf(project.id, input);
    const taskIds = input.tasks
      ? input.tasks.map((ref) => this.taskOf(project.id, ref).id)
      : this.mergedSince(project.id, input.package);
    const channel = input.channel ?? BUILD_DEFAULT_CHANNEL;
    const row = this.atomic(() => {
      if (input.recommended) this.unrecommend(project.id, input.package, channel);
      return repos.builds.create({
        project_id: project.id,
        package: input.package,
        build_version: input.build_version ?? facts?.version?.slice(0, 100) ?? null,
        repo: input.repo ?? null,
        commit: input.commit ?? null,
        run_id: runId ?? artifact?.run_id ?? null,
        pipeline_run_id: pipelineRunId,
        artifact_id: artifact?.id ?? null,
        file: artifact ? { name: artifact.name, size: artifact.size, sha256: artifact.sha256 } : null,
        image: input.image ? imageOf(input.image) : null,
        facts,
        task_ids: [...new Set(taskIds)],
        tests: input.tests ?? 'unknown',
        channel,
        recommended: input.recommended ?? false,
        notes: input.notes ?? '',
        created_by: actor,
      });
    });
    this.publish('build.created', row, actor, 'recorded');
    return this.get(row.id);
  }

  /** The recommended build of a package's channel. */
  recommended(projectId: string, pkg: string, channel: string): BuildRow | undefined {
    return this.repos.builds
      .list({ project_id: projectId, package: pkg })
      .find((b) => b.recommended && b.channel === channel);
  }

  /** The newest build of `pkg` a pipeline run recorded. */
  ofPipelineRun(projectId: string, pkg: string, pipelineRunId: string): BuildRow | undefined {
    return this.repos.builds
      .list({ project_id: projectId, package: pkg })
      .find((b) => b.pipeline_run_id === pipelineRunId);
  }

  /** The artifact the build is made of: the project's own, and no build yet. */
  private fileOf(projectId: string, input: BuildCreate): ArtifactRecord | undefined {
    if (!input.artifact_id) return undefined;
    const artifact = this.repos.artifacts.get(input.artifact_id);
    if (artifact?.project_id !== projectId) throw HttpError.notFound('artifact not found');
    const same = this.repos.builds.list({ project_id: projectId }).find((b) => b.artifact_id === artifact.id);
    if (same) {
      throw HttpError.conflict(`the artifact is build ${same.number} of ${same.package} already`, {
        reason: 'already_a_build',
        build_id: same.id,
      });
    }
    return artifact;
  }

  private async facts(file: ArtifactRecord): Promise<BuildFacts | null> {
    if (!this.opts.store) return null;
    return readFacts(this.opts.store, file, (err) =>
      this.opts.log?.warn({ err, artifact_id: file.id }, 'the file of a build could not be read for its facts'),
    );
  }

  update(id: string, patch: BuildPatch, actor: string, own: string | null, ifMatch?: number[]): Build {
    const row = checkVersion(this.load(id, own), ifMatch);
    const channel = patch.channel ?? row.channel;
    const recommended = patch.recommended ?? row.recommended;
    const next = this.atomic(() => {
      if (recommended) this.unrecommend(row.project_id, row.package, channel, row.id);
      return this.repos.builds.update(row.id, {
        ...(patch.tests !== undefined ? { tests: patch.tests } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        channel,
        recommended,
      });
    });
    this.publish(
      'build.updated',
      next,
      actor,
      recommended && !row.recommended ? `recommended in ${channel}` : 'changed',
    );
    return this.get(id);
  }

  install(
    id: string,
    input: BuildInstallCreate,
    actor: string,
    own: string | null,
    pipelineRunId: string | null = null,
  ): Build {
    const row = this.load(id, own);
    const target = this.targetOf(row.project_id, input);
    this.repos.builds.addInstall({
      build_id: row.id,
      kind: input.kind,
      target,
      note: input.note ?? '',
      by: actor,
      pipeline_run_id: pipelineRunId,
    });
    this.publish('build.installed', row, actor, `installed on ${target}`);
    return this.get(id);
  }

  delete(id: string, actor: string, own: string | null, ifMatch?: number[]): void {
    const row = checkVersion(this.load(id, own), ifMatch);
    this.repos.builds.delete(row.id);
    this.publish('build.deleted', row, actor, 'record removed');
  }

  /** The target's own name (404 for a device or node that is not there), so one device named by id and by name is one target. */
  targetOf(projectId: string, input: BuildInstallCreate): string {
    const ref = input.target.trim();
    if (input.kind === 'device') {
      const device = this.repos.testDevices
        .list()
        .find((d) => d.id === ref || d.name.toLowerCase() === ref.toLowerCase());
      // A device of other projects is not told apart from one that does not exist.
      if (!device || !(device.all_projects || device.allowed_projects.includes(projectId))) {
        throw HttpError.notFound(`no test device ${ref} for this project`);
      }
      return device.name;
    }
    if (input.kind === 'node') {
      const node = this.repos.nodes.list().find((n) => n.id === ref || n.name === ref);
      if (!node) throw HttpError.notFound(`node ${ref} not found`);
      return node.name;
    }
    return ref;
  }

  private taskOf(projectId: string, ref: string): Task {
    const task = this.repos.tasks.resolve(ref);
    if (!task || task.project_id !== projectId) throw HttpError.badRequest(`no task ${ref} in this project`);
    return task;
  }

  /** Tasks merged after the package's previous build, newest first; none for its first build (all would be meant). */
  private mergedSince(projectId: string, pkg: string): string[] {
    const since = this.repos.builds.list({ project_id: projectId, package: pkg })[0]?.created_at;
    if (!since) return [];
    return this.repos.tasks
      .mergedTasks(projectId)
      .filter((t) => t.at > since)
      .map((t) => t.id);
  }

  private unrecommend(projectId: string, pkg: string, channel: string, except?: string): void {
    for (const b of this.repos.builds.list({ project_id: projectId, package: pkg })) {
      if (b.recommended && b.channel === channel && b.id !== except) {
        this.repos.builds.update(b.id, { recommended: false });
      }
    }
  }

  private shape(rows: readonly BuildRow[]): Build[] {
    const { repos } = this;
    // The whole package decides what is superseded and what a target holds now.
    const packages = new Map<string, BuildRow[]>();
    const current = new Set<string>();
    const installs = new Map<string, Omit<BuildInstall, 'current'>[]>();
    for (const r of rows) {
      const key = JSON.stringify([r.project_id, r.package]);
      if (packages.has(key)) continue;
      const all = repos.builds.list({ project_id: r.project_id, package: r.package });
      packages.set(key, all);
      const newest = new Map<string, string>();
      for (const i of repos.builds.installs(all.map((b) => b.id))) {
        installs.set(i.build_id, [i, ...(installs.get(i.build_id) ?? [])]);
        newest.set(installKey(r, i), i.id);
      }
      for (const id of newest.values()) current.add(id);
    }
    return rows.map(({ task_ids, ...r }) => {
      const best = packages
        .get(JSON.stringify([r.project_id, r.package]))!
        .find((b) => b.recommended && b.channel === r.channel);
      return {
        ...r,
        tasks: task_ids.flatMap((id) => {
          const t = repos.tasks.resolve(id);
          return t ? [{ id: t.id, key: t.key, title: t.title }] : [];
        }),
        superseded_by:
          best && best.number > r.number
            ? { id: best.id, number: best.number, build_version: best.build_version }
            : null,
        installs: (installs.get(r.id) ?? []).map((i) => ({ ...i, current: current.has(i.id) })),
      };
    });
  }

  private atomic<T>(fn: () => T): T {
    return this.opts.db.transaction(fn);
  }

  private publish(
    type: 'build.created' | 'build.updated' | 'build.installed' | 'build.deleted',
    b: BuildRow,
    actor: string,
    what: string,
  ) {
    this.opts.events?.publish({
      type,
      actor,
      project_id: b.project_id,
      summary: `build ${b.build_version ?? b.number} of ${b.package} ${what}`,
      data: { build_id: b.id, package: b.package },
    });
  }
}
