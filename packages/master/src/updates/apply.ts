/**
 * "Update now" of the master (task VM-1334, SPEC §17.45.9): the update itself is the global self-update pipeline
 * (VM-1025, `docs/pipelines/self-update.yaml`: backup, update, health, automatic rollback); this starts it with
 * `TAG` = the release the check found (or a given tag) and reports how it is configured and its newest run.
 *
 * Who: the owner's start is the approval (no card); the global controller's start always waits for the owner's
 * approval card (`vibem system update apply`); `updates.auto_apply` starts it as `system` under the pipeline's own
 * `approval` setting.
 */
import {
  imageTag,
  MasterImageTag,
  masterUpdateChannel,
  PIPELINE_RUN_TERMINAL,
  type MasterRelease,
  type MasterUpdateApplyInfo,
  type MasterUpdateStatus,
  type Pipeline,
  type PipelineRun,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { PipelineRunService } from '../pipelines/executor.js';
import { isNewer, type MasterReleaseCheck, type RunningBuild, type UpdatesConfig } from './release-check.js';

export const SELF_UPDATE_PIPELINE = 'self-update';

export interface UpdateCaller {
  kind: 'owner' | 'controller' | 'system';
  actor: string;
}

export interface MasterUpdaterDeps {
  repos: Pick<Repositories, 'pipelines' | 'pipelineRuns'>;
  /** Absent without the pipeline executor: Update now is then not available. */
  runs?: Pick<PipelineRunService, 'start'> | undefined;
  /** `VIBEM_INSTALL_METHOD` / `VIBEM_INSTALL_DIR` of the install (install.sh writes them). */
  install?: { method: string; dir: string | null } | null;
  pipeline?: string;
}

export class MasterUpdater {
  constructor(private readonly deps: MasterUpdaterDeps) {}

  private get name(): string {
    return this.deps.pipeline ?? SELF_UPDATE_PIPELINE;
  }

  private pipeline(): Pipeline | undefined {
    return this.deps.repos.pipelines.getByName(null, this.name);
  }

  info(): MasterUpdateApplyInfo {
    const p = this.pipeline();
    const last = p ? this.deps.repos.pipelineRuns.list(p.id)[0] : undefined;
    const reason = !this.deps.runs
      ? 'the pipeline executor is not running on this master'
      : !p
        ? `no global pipeline "${this.name}": add docs/pipelines/self-update.yaml (edit its hosts and vars first) ` +
          'with vibem pipeline add -f self-update.yaml --global'
        : !p.enabled
          ? `the global pipeline "${this.name}" is disabled`
          : null;
    return {
      configured: reason === null,
      pipeline: this.name,
      pipeline_id: p?.id ?? null,
      reason,
      install: this.deps.install ?? null,
      run: last
        ? {
            id: last.id,
            status: last.status,
            tag: last.vars.TAG ?? null,
            created_at: last.created_at,
            ended_at: last.ended_at,
            error: last.error,
          }
        : null,
    };
  }

  /**
   * Starts the self-update pipeline with `TAG` (and `DIGEST`, the image digest the update check found for that tag,
   * when known: VM-62); 409 when it is missing, disabled or already running.
   */
  apply(tag: string, caller: UpdateCaller, digest?: string | null): { run: PipelineRun; approval_needed: boolean } {
    const parsed = MasterImageTag.safeParse(tag);
    if (!parsed.success) throw HttpError.badRequest(`not an image tag: ${tag}`, { field: 'tag' });
    const info = this.info();
    const p = this.pipeline();
    if (!info.configured || !p || !this.deps.runs) throw HttpError.conflict(info.reason ?? 'not configured');
    const active = this.deps.repos.pipelineRuns.list(p.id).find((r) => !PIPELINE_RUN_TERMINAL.includes(r.status));
    if (active) {
      throw HttpError.conflict(`an update is already under way: run ${active.id} of ${p.name} is ${active.status}`);
    }
    if (p.secrets.some((s) => s.env === 'TAG' || (digest && s.env === 'DIGEST'))) {
      throw HttpError.conflict(`pipeline ${p.name} uses TAG or DIGEST for a secret`);
    }
    const pin = digest && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
    // The owner's click is the approval; a controller always waits for the owner; auto_apply follows the pipeline.
    const approval = caller.kind === 'controller' ? true : caller.kind === 'system' ? p.approval : false;
    const run = this.deps.runs.start(p, {
      trigger: {
        type: 'manual',
        event_seq: null,
        ref: null,
        sha: null,
        data: { by: caller.actor, update: tag, ...(pin ? { digest: pin } : {}) },
      },
      vars: { TAG: tag, ...(pin ? { DIGEST: pin } : {}) },
      from: 0,
      copied: [],
      actor: caller.actor,
      approval,
    });
    return { run, approval_needed: run.status === 'waiting_approval' };
  }
}

/** `GET /system/update` (pure assembly). */
export function masterUpdateStatus(input: {
  config: UpdatesConfig;
  build: RunningBuild & { image: string | null };
  check: Pick<MasterReleaseCheck, 'state' | 'nextCheckAt'>;
  apply: MasterUpdateApplyInfo;
}): MasterUpdateStatus {
  const s = input.check.state();
  const channel = masterUpdateChannel(input.config.channel);
  const latest: MasterRelease | null = s.channel === channel ? s.latest : null;
  const image = input.build.image;
  return {
    check: input.config.check,
    channel,
    interval_hours: input.config.interval_hours,
    auto_apply: input.config.auto_apply,
    current: {
      version: input.build.version,
      commit: input.build.commit,
      image,
      tag: imageTag(image),
    },
    latest,
    available: isNewer(latest, s.ahead, input.build),
    checked_at: s.checked_at,
    next_check_at: input.check.nextCheckAt(),
    error: s.error,
    apply: input.apply,
  };
}
