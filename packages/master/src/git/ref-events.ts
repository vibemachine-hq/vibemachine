/**
 * Ref updates seen outside VibeMachine's own work become events (tasks 334, VM-784, VM-1128): `repo.pushed {repo_id,
 * repo, branch, before, after}` for branch moves, creations and deletions, `repo.tagged {repo_id, repo, tag, sha}` for
 * new or moved tags (pipeline `tag` triggers). Run branches (`runBranchMatcher`) and moves to one of VibeMachine's own
 * recent commits (`ownMergeShas`) are not reported; deleted tags neither.
 */
import { DEFAULT_AGENT_BRANCH_PATTERN, isRunBranch, isStrayBranch, type Repo } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';

/** Real branch moves in a task.merged event. The reviewed sha need not be the merge commit (VM-1998). */
export function reviewMoves(
  data: unknown,
): { repo: string; base: string; status: 'merged' | 'fast_forward'; sha: string | null }[] {
  const entries = (
    data as {
      repos?: { repo: string; base: string; status: string; sha: string | null; merge_sha?: string | null }[];
    } | null
  )?.repos;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((m) => {
    if (m.status !== 'merged' && m.status !== 'fast_forward') return [];
    return [
      {
        repo: m.repo,
        base: m.base,
        status: m.status,
        sha: m.merge_sha ?? (m.status === 'fast_forward' ? m.sha : null),
      },
    ];
  });
}

/** How long merge events count as "our" merge commits, unless the caller's heads are older. */
export const OWN_MERGE_WINDOW_MS = 24 * 3600_000;

/** Events whose `data.commit` is a commit the master itself made with the provider's file API (VM-784). */
const OWN_FILE_COMMIT_EVENTS = ['config.synced', 'memory.exported'];

/**
 * Commits VibeMachine itself produced in `repo` recently: its merges (`run.merged` and `task.merged` events of the repo) and the files it
 * committed through the provider API (`config.synced`, `memory.exported` of the project; a sha names one commit, so no
 * repo match is needed). The poller and the push webhooks (VM-784) do not report them as outside pushes.
 */
export function ownMergeShas(
  repos: Pick<Repositories, 'events'>,
  repo: Repo,
  now: number,
  from = now - OWN_MERGE_WINDOW_MS,
): Set<string> {
  const since = new Date(from).toISOString();
  const out = new Set<string>();
  for (const e of repos.events.list({ type: 'run.merged', project_id: repo.project_id, since })) {
    const data = e.data as { repo?: string; result?: { sha?: string } } | null;
    if (data?.repo === repo.name && data.result?.sha) out.add(data.result.sha);
  }
  for (const e of repos.events.list({ type: 'task.merged', project_id: repo.project_id, since })) {
    for (const move of reviewMoves(e.data)) if (move.repo === repo.name && move.sha) out.add(move.sha);
  }
  for (const type of OWN_FILE_COMMIT_EVENTS) {
    for (const e of repos.events.list({ type, project_id: repo.project_id, since })) {
      const commit = (e.data as { commit?: unknown } | null)?.commit;
      if (typeof commit === 'string' && commit) out.add(commit);
    }
  }
  return out;
}

/** The branch of a workspace terminal (`terminals/service.ts`): its id in lower case, unlike a run's. */
const TERMINAL_BRANCH = /^vibem\/term-[0-9a-hjkmnp-tv-z]{26}(-salvaged)?$/;

/**
 * Whether a branch of `repo` is one VibeMachine's runs push: named by the workspace repo's pattern, which names the
 * run branch in every repo of the project (`runBranch`, VM-2932), a chat's own, a workspace terminal's (VM-2939), or
 * what a salvage pushed beside one of them (`<branch>-salvaged`, `<branch>-salvaged-<sha>`).
 */
export function runBranchMatcher(repos: Pick<Repositories, 'repos'>, repo: Repo): (branch: string) => boolean {
  const workspace = repos.repos.list(repo.project_id).find((r) => r.role === 'workspace');
  const patterns = [workspace?.agent_branch_pattern ?? DEFAULT_AGENT_BRANCH_PATTERN, 'vibem/chat-{run}'];
  return (branch) => {
    const own = isStrayBranch(branch) ? branch.slice(0, branch.lastIndexOf('-')) : branch;
    return (
      patterns.some((p) => isRunBranch(p, branch) || isRunBranch(`${p}-salvaged`, own)) || TERMINAL_BRANCH.test(own)
    );
  };
}

/**
 * The branch's latest `repo.pushed` since `from` (default: the last day), whoever reported it. Only the latest tells where the branch was
 * reported to be (VM-1288): a force-push back to an earlier head, or a branch deleted again after it was re-created,
 * repeats an older event's head and must be reported.
 */
export function latestPush(
  repos: Pick<Repositories, 'events'>,
  repo: Repo,
  branch: string,
  now: number,
  from = now - OWN_MERGE_WINDOW_MS,
): { before: string | null; after: string | null; via?: string } | null {
  const since = new Date(from).toISOString();
  // Newest first.
  for (const e of repos.events.list({ type: 'repo.pushed', project_id: repo.project_id, since })) {
    const d = e.data as { repo_id?: unknown; branch?: unknown; before?: string; after?: string; via?: string } | null;
    if (d?.repo_id === repo.id && d.branch === branch)
      return { before: d.before ?? null, after: d.after ?? null, ...(d.via ? { via: d.via } : {}) };
  }
  return null;
}

/** One ref update: `before`/`after` null = the ref was created/deleted. */
export interface RefUpdate {
  /** Full ref name (`refs/heads/main`, `refs/tags/v1`). */
  ref: string;
  before: string | null;
  after: string | null;
}

/** The `<old> <new> <ref>` lines a post-receive hook reads (all-zero ids = no commit on that side). */
export function parseRefUpdates(text: string): RefUpdate[] {
  const sha = (v: string) => (/^0+$/.test(v) ? null : v);
  const out: RefUpdate[] = [];
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (refs\/\S+)$/.exec(line.trim());
    if (m) out.push({ ref: m[3]!, before: sha(m[1]!), after: sha(m[2]!) });
  }
  return out;
}

export interface RefEventDeps {
  repos: Pick<Repositories, 'repos' | 'events'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  now?: () => number;
}

/**
 * Publishes the events of `updates` in `repo` (`where` names the server in summaries: `on the remote`, `on the
 * built-in git server`). Returns how many events were published.
 */
export function publishRefUpdates(
  deps: RefEventDeps,
  repo: Repo,
  updates: readonly RefUpdate[],
  where: string,
): number {
  const own = ownMergeShas(deps.repos, repo, (deps.now ?? deps.repos.events.nowMs)());
  const isRun = runBranchMatcher(deps.repos, repo);
  let n = 0;
  for (const u of updates) {
    if (u.before === u.after) continue;
    if (u.ref.startsWith('refs/tags/')) {
      if (!u.after) continue;
      const tag = u.ref.slice('refs/tags/'.length);
      n++;
      deps.events?.publish({
        type: 'repo.tagged',
        actor: 'system',
        project_id: repo.project_id,
        summary: `${repo.name}: tag ${tag} pushed ${where} (${u.after.slice(0, 12)})`,
        data: { repo_id: repo.id, repo: repo.name, tag, sha: u.after },
      });
      continue;
    }
    if (!u.ref.startsWith('refs/heads/')) continue;
    const branch = u.ref.slice('refs/heads/'.length);
    if (isRun(branch)) continue;
    if (u.after && own.has(u.after)) continue;
    n++;
    deps.events?.publish({
      type: 'repo.pushed',
      actor: 'system',
      project_id: repo.project_id,
      summary:
        u.after === null
          ? `branch ${branch} of ${repo.name} was deleted ${where}`
          : `${repo.name}: ${branch} ${u.before === null ? 'created' : 'moved'} ${where} (${u.after.slice(0, 12)})`,
      data: { repo_id: repo.id, repo: repo.name, branch, before: u.before, after: u.after },
    });
  }
  return n;
}

/** Ref updates between two snapshots (`name → sha`) of refs under `prefix` (`refs/heads/`, `refs/tags/`). */
export function diffRefs(prefix: string, before: Record<string, string>, after: Record<string, string>): RefUpdate[] {
  const out: RefUpdate[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[name] ?? null;
    const now = after[name] ?? null;
    if (was !== now) out.push({ ref: `${prefix}${name}`, before: was, after: now });
  }
  return out;
}

/** Whether `remote` is a clone URL of the built-in repo `name` (`<base>/git/<name>.git`). */
export function builtinRemote(remote: string, name: string): boolean {
  try {
    return new URL(remote).pathname.endsWith(`/git/${name}.git`);
  } catch {
    return false;
  }
}
