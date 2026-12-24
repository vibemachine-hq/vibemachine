import { spawn } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { filtersOf, routes } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { projectRestriction } from '../auth/authorize.js';
import { explicitPermission } from '../auth/permissions.js';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import type { BackupService } from '../backups/service.js';
import type { JobService } from '../jobs/index.js';
import { PIPELINE_RUN_JOB, type PipelineRunService } from '../pipelines/executor.js';
import { pipelineCaller } from '../pipelines/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

/**
 * `/jobs` (SPEC §17.20, API.md "Jobs"): list/show/logs/cancel/retry. Project controllers see their project's jobs
 * only (global and other projects' jobs → 403 via the guard on `/jobs/:id`, filtered out of lists).
 */
export function registerJobRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  jobs: JobService,
  backups?: BackupService,
  /** Records an audit event (backup download and delete, VM-1530). */
  audit?: (event: { type: string; actor: string; summary: string; data: { name: string } }) => void,
  /** Pipeline runs: cancelling the job of one goes through them (VM-2240). */
  pipelineRuns?: () => PipelineRunService | undefined,
): void {
  /** The project a list or count is about: a project token's own, else the asked one, else all. */
  const projectOf = (ref: string | undefined, principal: Principal | null): string | undefined => {
    const project = ref ? deps.repos.projects.resolve(ref) : undefined;
    if (ref && !project) throw HttpError.notFound('project not found');
    return (principal ? projectRestriction(principal.grant) : null) ?? project?.id;
  };
  registerRoute(api, routes.listJobs, deps, ({ query, principal }) => {
    const projectId = projectOf(query.project, principal);
    const items = deps.repos
      .jobs!.list({
        ...(projectId ? { project_id: projectId } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.kind ? { kind: query.kind } : {}),
      })
      .filter(
        (j) => (!query.repo || j.params.repo_id === query.repo) && (!query.mirror || j.params.mirror === query.mirror),
      );
    return pageList(items, query, principal, {
      filters: filtersOf(routes.listJobs),
      sort: (j) => [j.created_at, j.id],
      order: 'desc',
    });
  });
  registerRoute(api, routes.getJobStats, deps, ({ query, principal }) => {
    const projectId = projectOf(query.project, principal);
    return deps.repos.jobs!.stats({
      ...(projectId ? { project_id: projectId } : {}),
      // Stored times are UTC with milliseconds; `since` may be written otherwise.
      ...(query.since ? { since: new Date(query.since).toISOString() } : {}),
    });
  });
  registerRoute(api, routes.getJob, deps, ({ params }) => jobs.load(params.id));
  registerRoute(api, routes.listJobLogs, deps, ({ params, query, principal }) =>
    pageList(deps.repos.jobs!.logs(jobs.load(params.id).id), query, principal, {
      filters: filtersOf(routes.listJobLogs),
      sort: (l) => [l.seq],
    }),
  );
  registerRoute(api, routes.cancelJob, deps, ({ params, principal, expectVersion, request }) => {
    const job = expectVersion(jobs.load(params.id));
    const runs = job.kind === PIPELINE_RUN_JOB ? pipelineRuns?.() : undefined;
    if (!runs) return jobs.cancel(job, actorOf(principal));
    // The job of a pipeline run: the same rights and effects as `POST /pipeline-runs/:id/cancel` (VM-2240).
    explicitPermission(request, 'pipelines.run', job.project_id);
    return runs.cancelJob(job, pipelineCaller(principal?.grant ?? null, actorOf(principal)));
  });
  registerRoute(api, routes.retryJob, deps, ({ params, principal, expectVersion }) => {
    const old = expectVersion(jobs.load(params.id));
    if (old.kind === PIPELINE_RUN_JOB) {
      // A run is never repeated in place: a rerun is a new run with a job of its own (VM-2240).
      const runId = String(old.params['run_id'] ?? '');
      throw HttpError.conflict(
        `the job of a pipeline run is not retried: rerun the run (Rerun on its page, or vibem pipeline rerun ${runId})`,
        { reason: 'pipeline_run', run_id: runId },
      );
    }
    const job = jobs.retry(old, actorOf(principal));
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.runGc, deps, ({ body, principal }) => {
    const { job } = jobs.enqueue(
      { kind: 'gc', scope: 'global', key: body.key ?? null, max_attempts: 3, created_by: actorOf(principal) },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  });
  // Backups (SPEC §15, task VM-6): owner only; a master without a database file has nothing to back up.
  registerRoute(api, routes.runBackup, deps, ({ body, principal }) => {
    if (!backups) throw HttpError.conflict('this master has no database file to back up (in-memory database)');
    // VM-1530: a subset of parts, and of the built-in git repos.
    const parts = body.parts ?? backups.scheduledParts();
    if (body.repos && !parts.includes('git')) throw new HttpError(400, 'validation_failed', 'repos needs the git part');
    const { job } = jobs.enqueue(
      {
        kind: 'backup',
        scope: 'global',
        key: body.key ?? null,
        params: {
          trigger: 'manual',
          ...(body.parts ? { parts: body.parts } : {}),
          ...(body.repos ? { repos: body.repos } : {}),
        },
        max_attempts: 2,
        created_by: actorOf(principal),
      },
      { reuseActive: true },
    );
    return { job_id: job.id, job };
  });
  registerRoute(api, routes.getBackups, deps, async () =>
    backups ? backups.list() : { dir: null, interval_hours: null, keep: 0, items: [] },
  );
  registerRoute(api, routes.getBackupEstimate, deps, async () => {
    if (!backups) throw HttpError.conflict('this master has no database file to back up (in-memory database)');
    return backups.estimate();
  });
  // Download (VM-1530): owner only by scope (a backup with the vault key opens every secret); a tar of the backup dir,
  // streamed by the system's tar, audited.
  registerRoute(api, routes.downloadBackup, deps, async ({ params, principal, reply }) => {
    const path = backups ? await backups.find(params.name) : undefined;
    if (!path) throw HttpError.notFound('backup not found');
    const tar = spawn('tar', ['-cf', '-', '-C', dirname(path), basename(path)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const ready = await new Promise<Error | null>((resolve) => {
      tar.once('spawn', () => resolve(null));
      tar.once('error', (err) => resolve(err));
    });
    if (ready) throw HttpError.conflict(`cannot archive the backup: ${ready.message}`);
    let stderr = '';
    tar.stderr.on('data', (d: Buffer) => void (stderr = (stderr + d.toString()).slice(-2000)));
    tar.on('close', (code) => {
      if (code !== 0 && code !== null) reply.log.warn({ code, stderr, backup: params.name }, 'backup tar failed');
    });
    reply.raw.on('close', () => {
      if (tar.exitCode === null) tar.kill();
    });
    audit?.({
      type: 'backup.downloaded',
      actor: actorOf(principal),
      summary: `backup ${params.name} downloaded`,
      data: { name: params.name },
    });
    reply
      .type('application/x-tar')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="${params.name}.tar"`);
    return reply.send(tar.stdout) as never;
  });
  registerRoute(api, routes.deleteBackup, deps, async ({ params, principal }) => {
    if (!backups || !(await backups.remove(params.name))) throw HttpError.notFound('backup not found');
    audit?.({
      type: 'backup.deleted',
      actor: actorOf(principal),
      summary: `backup ${params.name} deleted`,
      data: { name: params.name },
    });
    return { ok: true as const };
  });
}
