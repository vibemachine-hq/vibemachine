/**
 * Worker run summaries leave memory (VM-1925, part 1 of VM-1762).
 *
 * Dev, test, merge, research and design runs keep their summary on the run since VM-1925. This data migration moves
 * the summaries such runs wrote into memory before: the current `run_summary` entry tagged `run:<id>` of a worker run
 * becomes the run's `summary` (unless the run has one already), then every `run_summary` entry of that run — current
 * and superseded — is deleted, and the owner gets one notice with the counts. Controller and chat summaries stay.
 * Entries whose run no longer exists are left alone. Idempotent: once no worker run has a memory summary it changes
 * nothing.
 */
import { NOTICE_TTL_DAYS, type Memory, type Run } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import { summaryOnRun } from './summary.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const RUN_SUMMARIES_MIGRATION_ID = 'VM-1925-run-summaries';

const ACTOR = 'system:memory-migration';
const RUN_TAG = /^run:([0-9a-z]{26})$/;

/** The worker run a `run_summary` entry belongs to, or null (a controller/chat summary or a run that is gone). */
function workerRunOf(db: MasterDatabase, m: Pick<Memory, 'kind' | 'tags'>): Run | null {
  if (m.kind !== 'run_summary') return null;
  for (const tag of m.tags) {
    const id = RUN_TAG.exec(tag)?.[1];
    if (!id) continue;
    const run = db.repos.runs.get(id.toUpperCase()) as Run | undefined;
    return run && summaryOnRun(run) ? run : null;
  }
  return null;
}

/** Whether memory holds a summary of a worker run. */
export function runSummariesNeeded(db: MasterDatabase): boolean {
  return db.repos.projects
    .list()
    .some((p) => db.repos.memory.list(p.id, { kind: 'run_summary' }).some((m) => workerRunOf(db, m) !== null));
}

export interface RunSummariesReport {
  /** Summaries moved onto their runs. */
  moved: number;
  /** Memory entries deleted (current and superseded). */
  deleted: number;
  /** The owner's notice; null when nothing changed. */
  notice_id: string | null;
}

/** Moves and deletes; synchronous, the data migration wraps it in a transaction. */
export function migrateRunSummaries(db: MasterDatabase, now: () => number = Date.now): RunSummariesReport {
  const { repos } = db;
  const report: RunSummariesReport = { moved: 0, deleted: 0, notice_id: null };
  const projects: string[] = [];
  for (const project of repos.projects.list()) {
    const entries = repos.memory.list(project.id, { kind: 'run_summary' });
    let deleted = 0;
    // Current entries first: their text moves before anything of the run is deleted.
    const ordered = [...entries].sort((a, b) => Number(a.superseded_by !== null) - Number(b.superseded_by !== null));
    const doomed: string[] = [];
    for (const m of ordered) {
      const run = workerRunOf(db, m);
      if (!run) continue;
      if (m.superseded_by === null && !m.stale_at && repos.runs.summary(run.id) === null) {
        repos.runs.setSummary(run.id, m.body);
        report.moved++;
      }
      doomed.push(m.id);
    }
    // Superseded ones point at the newer entry (set null on delete): oldest first keeps every step valid.
    for (const id of doomed.reverse()) if (repos.memory.delete(id)) deleted++;
    if (deleted > 0) projects.push(`- ${project.slug}: ${deleted}`);
    report.deleted += deleted;
  }
  if (report.deleted === 0) return report;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `Run summaries moved out of memory: ${report.deleted} entries`,
    context: [
      'Dev, test, merge, research and design runs keep their summary on the run now (run page, `vibem run show`); ' +
        'memory keeps decisions, facts and the controller and chat summaries (VM-1762). The summaries these runs ' +
        `had written into memory were moved onto their runs (${report.moved}) and deleted from memory, per project:`,
      '',
      ...projects,
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: ACTOR,
  });
  report.notice_id = item.id;
  return report;
}
