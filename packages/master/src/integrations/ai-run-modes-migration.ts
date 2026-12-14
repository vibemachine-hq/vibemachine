/**
 * ai integration `run_modes` without research and design (VM-1904).
 *
 * Since VM-1839/1840 research and design tasks run as dev runs, so an ai integration whose owner-only `run_modes` named
 * `research` or `design` (and not `dev`) never served those tasks. This data migration rewrites the stored list of
 * every such row with `mcpSessionModes` (`research`/`design` → `dev`, deduplicated, session-mode order) and tells the
 * owner in one notice which integrations changed. Reads and writes already map the two modes, so the rows only lose a
 * stale value. Idempotent: once no row lists them it changes nothing.
 */
import { mcpSessionModes, NOTICE_TTL_DAYS, SIDE_MODES } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { NOTICE_OK } from '../inbox/notice.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const AI_RUN_MODES_MIGRATION_ID = 'VM-1904-ai-run-modes';

const ACTOR = 'system:config-migration';

/** The stored run modes of a row when they name research or design; null otherwise. */
function staleModes(row: Pick<IntegrationRow, 'run_modes'>): string[] | null {
  const modes: unknown = row.run_modes;
  if (!Array.isArray(modes)) return null;
  const list = modes.filter((m): m is string => typeof m === 'string');
  return list.some((m) => (SIDE_MODES as readonly string[]).includes(m)) ? list : null;
}

/** Whether an integration's `run_modes` still list research or design. */
export function aiRunModesNeeded(db: MasterDatabase): boolean {
  return db.repos.integrations.list().some((r) => staleModes(r) !== null);
}

export interface AiRunModesReport {
  /** Names of the rows whose run modes changed. */
  integrations: string[];
  /** The owner's notice; null when nothing changed. */
  notice_id: string | null;
}

/** Rewrites the stale run modes and leaves the owner a notice. Synchronous; the data migration wraps it in a transaction. */
export function migrateAiRunModes(db: MasterDatabase, now: () => number = Date.now): AiRunModesReport {
  const { repos } = db;
  const report: AiRunModesReport = { integrations: [], notice_id: null };
  const describe: string[] = [];
  for (const row of repos.integrations.list()) {
    const before = staleModes(row);
    if (!before) continue;
    const after = mcpSessionModes(before);
    repos.integrations.update(row.id, { run_modes: after.length ? after : null });
    report.integrations.push(row.name);
    describe.push(`- \`${row.name}\`: ${before.join(', ')} → ${after.join(', ') || "(the provider's default)"}`);
  }
  if (report.integrations.length === 0) return report;
  const n = report.integrations.length;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `AI run modes: research and design became dev on ${n} integration${n === 1 ? '' : 's'}`,
    context: [
      'Research and design tasks run as dev runs now (VM-1839), so the run modes research and design no longer ' +
        'exist. These AI integrations listed them in their run modes; they now serve dev runs instead:',
      '',
      ...describe,
      '',
      'Change the run modes with `vibem integration set <name> --run-modes …` if the integration should not serve ' +
        'dev runs.',
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: ACTOR,
  });
  report.notice_id = item.id;
  return report;
}
