/**
 * What fetching a session's other repos brought (task VM-772, event `run.repos_fetched`): the wake row of a workshop
 * chat's transcript ("✓ wake  workspace restored · fetched uad (main → 4f1a2c9, 6 new commits)") and the attached
 * repos' real fetch time and head in the workshop's right column.
 */
import type { ActivityEvent } from '@vibem/shared';
import type { ToolBlock } from '../../transcript/model.js';

export interface RepoFetchInfo {
  repo: string;
  branch: string;
  before: string | null;
  after: string | null;
  new_commits: number | null;
}

export interface ReposFetched {
  id: string;
  ts: string;
  workshop: boolean;
  repos: RepoFetchInfo[];
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A `run.repos_fetched` event's payload; null for anything else or a malformed one. */
export function reposFetchedOf(e: Pick<ActivityEvent, 'id' | 'ts' | 'type' | 'data'>): ReposFetched | null {
  if (e.type !== 'run.repos_fetched' || !Array.isArray(e.data['repos'])) return null;
  const repos: RepoFetchInfo[] = [];
  for (const raw of e.data['repos'] as unknown[]) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const repo = str(r['repo']);
    if (!repo) continue;
    repos.push({
      repo,
      branch: str(r['branch']) ?? '',
      before: str(r['before']),
      after: str(r['after']),
      new_commits: typeof r['new_commits'] === 'number' ? r['new_commits'] : null,
    });
  }
  return { id: e.id, ts: e.ts, workshop: e.data['workshop'] === true, repos };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** `uad (main → 4f1a2c9, 6 new commits)`; `up to date`; a first clone; a branch the remote lacks. */
export function fetchText(f: RepoFetchInfo): string {
  if (!f.after) return `${f.repo} (no ${f.branch || 'branch'} on the remote)`;
  const head = `${f.branch} → ${f.after.slice(0, 7)}`;
  const what =
    f.new_commits === 0
      ? 'up to date'
      : f.new_commits !== null
        ? `${plural(f.new_commits, 'new commit')}`
        : f.before
          ? 'history changed'
          : 'first clone';
  return `${f.repo} (${head}, ${what})`;
}

/** The one-line summary of the wake row. */
export function wakeSummary(w: ReposFetched): string {
  const fetched = `fetched ${w.repos.map(fetchText).join(', ')}`;
  return w.workshop ? `workspace restored · ${fetched}` : fetched;
}

/** The transcript row: a system tool row (never grouped with the agent's calls), placed by the event's time. */
export function wakeBlock(w: ReposFetched): ToolBlock {
  const text = w.repos
    .map(
      (f) =>
        `${fetchText(f)}${f.before && f.after && f.before !== f.after ? `\n  ${f.before.slice(0, 7)}..${f.after.slice(0, 7)}` : ''}`,
    )
    .join('\n');
  return {
    type: 'tool',
    key: `wake-${w.id}`,
    seq: -1,
    at: w.ts,
    name: w.workshop ? 'wake' : 'fetch',
    label: w.workshop ? 'wake' : 'fetch',
    args: wakeSummary(w),
    input: { repos: w.repos },
    vibem: false,
    system: true,
    result: { ok: true, text, images: [] },
  };
}

/** The newest fetch of each repo (events newest first or in any order), by repo name. */
export function latestFetches(events: readonly ReposFetched[]): Map<string, { ts: string; fetch: RepoFetchInfo }> {
  const out = new Map<string, { ts: string; fetch: RepoFetchInfo }>();
  for (const e of events) {
    for (const f of e.repos) {
      const have = out.get(f.repo);
      if (!have || have.ts < e.ts) out.set(f.repo, { ts: e.ts, fetch: f });
    }
  }
  return out;
}
