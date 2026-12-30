/**
 * Builds in pipelines (SPEC §17.45.11, task VM-3142). A pipeline names the packages it takes (`builds`): a new run gets
 * the recommended build of each channel, fixed on the run, so that every step, a resume after a restart and a rerun use
 * the same one. Steps get it as `VIBEM_BUILD_<NAME>_*` and `{{builds.<name>.<field>}}`. A step that succeeded may record
 * the build it made (`record_build`) and where it installed one (`record_installs`).
 *
 * What cannot be recorded never fails the step: the deploy took place, and a rollback for a missing record would undo
 * it. The step says what is missing instead.
 */
import {
  BuildCreate,
  BuildInstallCreate,
  type BuildTargetKind,
  type PipelineBuildInput,
  type PipelineRecordBuild,
  type PipelineRecordInstall,
  type PipelineRun,
  type PipelineRunBuild,
} from '@vibem/shared';
import type { ZodType } from 'zod';
import type { BuildService } from '../builds/service.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { describeBuild } from './build-fields.js';
import type { PipelineDefinition } from './executor.js';
import type { PipelineStepContext, PipelineStepResult } from './targets.js';
import { fill } from './targets/http.js';

/** What recording reads of a step's context. */
export type RecordContext = Pick<PipelineStepContext, 'run' | 'step' | 'env' | 'outputs' | 'redact'> &
  Pick<PipelineStepResult, 'file'>;

export interface PipelineBuildsDeps {
  service: BuildService;
  repos: Pick<Repositories, 'projects' | 'pipelineRuns' | 'artifacts'>;
}

export class PipelineBuilds {
  constructor(private readonly deps: PipelineBuildsDeps) {}

  /** The input builds of a new run; `kept`: what the run it reruns got. */
  resolve(
    projectId: string | null,
    inputs: readonly PipelineBuildInput[],
    kept: readonly PipelineRunBuild[] = [],
  ): PipelineRunBuild[] {
    return inputs.map((input) => {
      const old = kept.find((k) => k.name === input.name && k.build);
      if (old) return old;
      const row = projectId ? this.deps.service.recommended(projectId, input.package, input.channel) : undefined;
      return {
        ...input,
        build: row
          ? {
              id: row.id,
              number: row.number,
              build_version: row.build_version,
              repo: row.repo,
              commit: row.commit,
              artifact_id: row.artifact_id,
              file: row.file,
              image: row.image,
            }
          : null,
      };
    });
  }

  /** Why a run cannot start with its input builds: one is missing, or its file is gone and a step needs it. */
  problem(run: PipelineRun, def: Pick<PipelineDefinition, 'steps'>): string | null {
    const onNode = def.steps.some((s) => s.target.node || s.target.docker);
    for (const b of run.builds ?? []) {
      if (!b.build) return describeBuild(b);
      const { file, artifact_id: artifact } = b.build;
      if (onNode && file && !(artifact && this.deps.repos.artifacts.get(artifact))) {
        return `${describeBuild(b)}: its file ${file.name} was removed`;
      }
    }
    return null;
  }

  /** Why nothing can be installed on `target` (a device or node that is not there), null when it can. */
  targetProblem(projectId: string, kind: BuildTargetKind, target: string): string | null {
    try {
      this.deps.service.targetOf(projectId, { kind, target });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Records what a succeeded step made and installed; answers what could not be recorded, null when all was. `log` gets
   * a line per record.
   */
  async record(ctx: RecordContext, log: (line: string) => void): Promise<string | null> {
    const { record_build: made, record_installs: installs = [] } = ctx.step;
    const problems: string[] = [];
    const attempt = async (what: string, work: () => string | Promise<string>) => {
      try {
        log(await work());
      } catch (err) {
        problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (made) {
      await attempt(`build of ${made.package} not recorded`, async () => {
        if (made.file === undefined) return this.recordBuild(ctx, made);
        const stored = ctx.file ?? { error: 'the step stored no file' };
        if ('error' in stored) throw new Error(stored.error);
        return this.recordBuild(ctx, made, stored.artifact_id).catch((err: unknown) => {
          const why = err instanceof Error ? err.message : String(err);
          throw new Error(`${why} (its file is stored as artifact ${stored.artifact_id})`);
        });
      });
    }
    for (const i of installs) {
      await attempt(`installation on ${i.kind} ${i.target} not recorded`, () => this.recordInstall(ctx, i));
    }
    return problems.length ? problems.join('; ') : null;
  }

  /** `stored`: the artifact of the file the step built. */
  private async recordBuild(ctx: RecordContext, r: PipelineRecordBuild, stored?: string): Promise<string> {
    const project = ctx.run.project_id ? this.deps.repos.projects.get(ctx.run.project_id) : undefined;
    if (!project) throw new Error('a build belongs to a project');
    const text = filler(ctx);
    // Optional facts a step had no value for are left out; the artifact and the image are not.
    const optional = (v: string | undefined) => (v === undefined ? undefined : text(v) || undefined);
    const digest = optional(r.digest);
    const checkedOut = Object.entries(ctx.run.commits ?? {}).filter(([repo]) => !r.repo || repo === r.repo);
    const [source] = checkedOut.length === 1 ? checkedOut : [];
    const commit = optional(r.commit);
    const body = check(BuildCreate, {
      package: r.package,
      ...(r.image !== undefined ? { image: { ref: text(r.image), ...(digest ? { digest } : {}) } } : {}),
      ...(r.artifact !== undefined ? { artifact_id: text(r.artifact) } : {}),
      ...(stored !== undefined ? { artifact_id: stored } : {}),
      build_version: optional(r.version),
      commit: commit ?? source?.[1],
      repo: r.repo ?? (commit ? undefined : source?.[0]),
      tests: r.tests,
      channel: r.channel,
      recommended: r.recommended,
      notes: optional(r.notes),
    });
    const b = await this.deps.service.create(project, body, actorOf(ctx.run), null, ctx.run.id);
    return `recorded build ${b.number}${b.build_version ? ` (${b.build_version})` : ''} of ${b.package}, ${b.channel}`;
  }

  private recordInstall(ctx: RecordContext, r: PipelineRecordInstall): string {
    const text = filler(ctx);
    const id = r.build ? ctx.run.builds?.find((b) => b.name === r.build)?.build?.id : this.madeIn(ctx.run, r.package!);
    if (!id) throw new Error(r.build ? `the run has no build ${r.build}` : `no step recorded a build of ${r.package}`);
    const body = check(BuildInstallCreate, {
      kind: r.kind,
      target: text(r.target),
      note: r.note === undefined ? undefined : text(r.note) || undefined,
    });
    const b = this.deps.service.install(id, body, actorOf(ctx.run), ctx.run.project_id, ctx.run.id);
    return `recorded build ${b.number} of ${b.package} as installed on ${r.kind} ${body.target}`;
  }

  /** The newest build of `pkg` this run recorded, or the runs it reruns from a later step. */
  private madeIn(run: PipelineRun, pkg: string): string | undefined {
    const seen = new Set<string>();
    for (let r: PipelineRun | undefined = run; r?.project_id && !seen.has(r.id);) {
      seen.add(r.id);
      const b = this.deps.service.ofPipelineRun(r.project_id, pkg, r.id);
      if (b) return b.id;
      r = r.rerun_of ? this.deps.repos.pipelineRuns.get(r.rerun_of) : undefined;
    }
    return undefined;
  }
}

const actorOf = (run: PipelineRun) => `pipeline:${run.pipeline_id}`;

/** Fills placeholders; a secret a step printed as an output is not stored with a build. */
const filler = (ctx: RecordContext) => (t: string) => ctx.redact(fill(t, ctx, (v) => v)).trim();

/** Parses what a step filled in; the message names the field, not the value (it may hold anything a step printed). */
function check<T>(schema: ZodType<T>, body: object): T {
  const res = schema.safeParse(body);
  if (res.success) return res.data;
  throw HttpError.badRequest(res.error.issues.map((i) => `${i.path.join('.') || 'record'}: ${i.message}`).join(', '));
}
