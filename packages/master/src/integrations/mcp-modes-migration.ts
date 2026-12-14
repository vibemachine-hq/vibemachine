/**
 * Integration "MCP for agents" modes without research and design (VM-1903).
 *
 * Since VM-1839/1840 research and design tasks run as dev runs, so a server an integration's toggle switched on only for
 * `research` or `design` never reached a session. This data migration rewrites the stored `mcp.modes` of every
 * integration row with `mcpSessionModes` (`research`/`design` → `dev`, deduplicated, session-mode order) and tells the
 * owner in one notice which integrations changed. Reads and writes already map the two modes, so the rows only lose a
 * stale value. Idempotent: once no row lists them it changes nothing.
 */
import { mcpSessionModes, NOTICE_TTL_DAYS, SIDE_MODES } from '@vibem/shared';
import type { MasterDatabase } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { NOTICE_OK } from '../inbox/notice.js';

/** Id of the data migration (`vibem-master migrate status`). */
export const MCP_MODES_MIGRATION_ID = 'VM-1903-mcp-modes';

const ACTOR = 'system:config-migration';

/** The stored modes of a row's toggle when they name research or design; null otherwise. */
function staleModes(row: Pick<IntegrationRow, 'mcp'>): string[] | null {
  const modes = (row.mcp as { modes?: unknown }).modes;
  if (!Array.isArray(modes)) return null;
  const list = modes.filter((m): m is string => typeof m === 'string');
  return list.some((m) => (SIDE_MODES as readonly string[]).includes(m)) ? list : null;
}

/** Whether a row's MCP toggle still lists research or design. */
export function mcpModesNeeded(db: MasterDatabase): boolean {
  return db.repos.integrations.list().some((r) => staleModes(r) !== null);
}

export interface McpModesReport {
  /** Names of the rows whose modes changed. */
  integrations: string[];
  /** The owner's notice; null when nothing changed. */
  notice_id: string | null;
}

/** Rewrites the stale modes and leaves the owner a notice. Synchronous; the data migration wraps it in a transaction. */
export function migrateMcpModes(db: MasterDatabase, now: () => number = Date.now): McpModesReport {
  const { repos } = db;
  const report: McpModesReport = { integrations: [], notice_id: null };
  const describe: string[] = [];
  for (const row of repos.integrations.list()) {
    const before = staleModes(row);
    if (!before) continue;
    const after = mcpSessionModes(before);
    repos.integrations.update(row.id, { mcp: { ...row.mcp, modes: after } });
    report.integrations.push(row.name);
    describe.push(`- \`${row.name}\`: ${before.join(', ')} → ${after.join(', ') || '(none)'}`);
  }
  if (report.integrations.length === 0) return report;
  const n = report.integrations.length;
  const item = repos.inbox.create({
    project_id: null,
    type: 'notice',
    urgency: 'low',
    blocking: false,
    title: `MCP for agents: research and design became dev on ${n} integration${n === 1 ? '' : 's'}`,
    context: [
      'Research and design tasks run as dev runs now (VM-1839), so the "MCP for agents" run modes research and ' +
        'design no longer exist. These integrations listed them; their servers now reach dev runs instead:',
      '',
      ...describe,
      '',
      'Untick dev in the integration’s "MCP for agents" dialog if dev runs should not get the server.',
    ].join('\n'),
    options: [{ key: NOTICE_OK, label: 'OK' }],
    default_option: NOTICE_OK,
    auto_resolve_at: new Date(now() + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
    created_by: ACTOR,
  });
  report.notice_id = item.id;
  return report;
}
