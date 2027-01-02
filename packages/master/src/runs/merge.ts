/**
 * Post-run merge (SPEC §6.5, task 52): after a run ended with work (succeeded, stopped, limited), every project repo
 * with commits on the run branch the node pushed is merged into its `merge_to` on the git provider — fast-forward,
 * else a merge commit — and the run branch is deleted (a deletion that fails is a warning, VM-3177). A conflict changes nothing on `merge_to` and becomes a
 * **merge task** (type `merge`, priority 0), which makes the next run a merge run (§6.2) that gets the project's
 * agent-editable `merge-rules` prompt. Merges of one project run one after another. Once `merge_to` contains a
 * conflicting branch (the merge run merged it), the branch is deleted on the provider too (task 300).
 *
 * Untrusted input (task VM-856): a run that worked on an untrusted task (external content, VM-844) or read untrusted
 * integration results (`vibem pr`, `vibem issue`: issue and pull request text) is not merged on its own. Its branches are held, a
 * **hold task** (type `merge`, backlog, untrusted: no run picks it) names them and the run's review tasks depend on it,
 * and an owner-only approval (gate {@link MERGE_HOLD_GATE}) shows the diff summary, the test and gate results of the
 * handoffs and the untrusted sources. **Merge** merges the held branches (the secret scan still runs); **Decline**
 * leaves them unmerged and sends the run's review tasks back with the owner's note.
 *
 * Per-task merge (task VM-1603, workflow v2): a dev run's `vibem task review` names the commit of each repo it brought
 * up to date with `merge_to`; {@link MergeService.integrateTask} merges that commit in the same queue (secret scan
 * first, fast-forward else a merge commit, the run branch kept) and records it on the task (`merged`). The run-end
 * merge then carries only the leftovers and deletes the branch.
 *
 * A git server that does not answer (task VM-3135): the run-end merge waits, marked on the run like one whose node is
 * away, and runs again when the server is back ({@link MergeService.serviceRecovered}). No failure, no merge task.
 *
 * Pre-merge gate (task VM-1696, VM-1702): a branch whose changes need the project's `merge.pre_gate` (a shared area,
 * too many packages or tasks; {@link preGateDecision}) is not merged on review or at the run end. It is held like an
 * untrusted run's: a hold task the review tasks depend on and an owner card naming the reasons; until the gate run
 * (VM-1703) settles it, the owner merges or declines it there.
 */
import type {
  GitIdentity,
  GitProvider,
  InboxItem,
  JsonObject,
  MergeBranchInput,
  MergeBranchResult,
  PreGateOffer,
  PullRequestInfo,
  Repo,
  Run,
  Task,
  TaskIntegration,
  TaskMerge,
  TaskPreGate,
} from '@vibem/shared';
import { preGateDecision, preGateLine, type PreGateConfig } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { dropLinks, foreignLinks } from '../git/links.js';
import { reviewMoves } from '../git/ref-events.js';
import { repoGit, type ProjectGit } from '../git/providers.js';
import type { PromptService } from '../prompts/index.js';
import { claimIds, superseded } from '../tasks/claims.js';
import { recordDocChange } from '../tasks/document-review.js';
import type { TaskActor, TaskService } from '../tasks/service.js';
import type { RunLogService } from './run-log.js';
import { HealthItems } from '../inbox/health.js';
import { looksLikeOutage } from './setup-retry.js';
import { runSummaryText } from './summary.js';

/** Project prompt merge runs get (agent-editable: merge runs refine it, every edit is a version). */
export const MERGE_RULES_PROMPT = 'merge-rules';

export const MERGE_RULES_DEFAULT = `# Merge rules of this project
- Keep the intent of both sides; when two changes do the same thing, keep the newer, more complete one.
- Generated files (lockfiles, snapshots, built assets): take the target branch's version, then regenerate them.
- A generated file the target branch no longer tracks (ignored there, e.g. a generated reference doc): remove it from
  the index (\`git rm --cached <file>\`) instead of merging it.
- Never drop tests from either side; run the tests covering every file that had a conflict.
- Edit these rules (\`vibem prompt edit ${MERGE_RULES_PROMPT}\`) when you learn something that would have made this
  merge easier.
`;

/** Title of the merge task of a conflicting branch; {@link MERGE_TASK_TITLE} parses it back. */
export const mergeTaskTitle = (branch: string, base: string, repo: string) => `Merge ${branch} into ${base} (${repo})`;
const MERGE_TASK_TITLE = /^Merge (\S+) into (\S+) \(([^()]+)\)$/;
/** Merge tasks whose conflicting branch is still cleaned up after a successful merge (task 300). */
const CLEANUP_WINDOW_MS = 14 * 24 * 3600_000;

const SYSTEM = { kind: 'controller', actor: 'system' } as const;
/** Marks comments VibeMachine writes on the git provider, so the sync never reads them back as review comments. */
export const VIBEM_MARK = '<!-- vibemachine -->\n';
/** Runs that still hold their tasks (a merge task they hold is theirs to finish). */
const ACTIVE_RUN_STATUSES = ['queued', 'starting', 'running', 'idle'] as const;

/** Gate of the owner-only approval of a held merge (task VM-856). */
export const MERGE_HOLD_GATE = 'untrusted_merge';
export const MERGE_HOLD_APPROVE = 'merge';
export const MERGE_HOLD_DECLINE = 'decline';
export const MERGE_HOLD_OPTIONS = [
  {
    key: MERGE_HOLD_APPROVE,
    label: 'Merge',
    description: 'I reviewed the diff: merge the held branches (the secret scan still runs).',
  },
  {
    key: MERGE_HOLD_DECLINE,
    label: 'Decline',
    description: 'Leave the branches unmerged; the run’s tasks go back with your note.',
  },
];
/** Title of a held run's approval card; the run id in it is read back by the answer. */
export const holdTitle = (runId: string) => `Merge held for review: run ${runId} worked on untrusted input`;
/** Title of the hold task of a merge held for the pre-merge gate (VM-1702); {@link gateHoldRun} reads it back. */
export const gateHoldTaskTitle = (runId: string) => `Pre-merge gate before merging run ${runId}`;
const GATE_HOLD_TASK = /^Pre-merge gate before merging run ([0-9A-HJKMNP-TV-Z]{26})$/;
/** The run whose merge a pre-gate hold task holds (VM-1704); undefined = not a pending gate hold. */
export function gateHoldRun(task: Pick<Task, 'title' | 'type' | 'labels' | 'status'>): string | undefined {
  if (task.type !== 'merge' || !task.labels.includes('pre-gate') || task.status !== 'backlog') return undefined;
  return GATE_HOLD_TASK.exec(task.title)?.[1];
}

/**
 * The project's pending pre-merge gates as test work (task VM-1706): each pending gate hold task with its run, the
 * reasons from its description, the held branches (the run's writable repos with commits) and the gate commands.
 */
export function pendingPreGates(
  repos: Pick<Repositories, 'tasks' | 'runs' | 'repos'>,
  projectId: string,
  commands: readonly string[],
): PreGateOffer[] {
  const out: PreGateOffer[] = [];
  const projectRepos = repos.repos.list(projectId);
  for (const t of repos.tasks.list(projectId, { status: 'backlog' })) {
    const runId = gateHoldRun(t);
    const run = runId ? (repos.runs.get(runId) as Run | undefined) : undefined;
    if (!run) continue;
    const reasons = (t.description.split('Why the gate applies:\n')[1] ?? '')
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).trim())
      .slice(0, 20);
    out.push({
      hold: t.key,
      run_id: run.id,
      reasons,
      repos: projectRepos
        .filter((r) => !r.readonly && r.role !== 'reference')
        .filter((r) => run.branches?.[r.name] && (run.commits ?? []).some((c) => c.repo === r.name))
        .map((r) => ({ repo: r.name, branch: run.branches![r.name]!, base: r.merge_to })),
      commands: [...commands],
    });
  }
  return out;
}

/** A gate result reported on a hold task (VM-1704, `POST /tasks/:id/pre-gate`). */
export interface PreGateReport {
  result: 'passed' | 'failed';
  tests?: { passed: number; failed: number };
  failures?: { test: string; task?: string; message?: string }[];
  note?: string;
}

/** Title of the card of a merge held for the pre-merge gate (VM-1702); read back like {@link holdTitle}. */
export const gateHoldTitle = (runId: string) => `Merge held for review: run ${runId} needs the pre-merge gate`;
const HOLD_TITLE = /^Merge held for review: run ([0-9A-HJKMNP-TV-Z]{26}) /;
/** Marker lines near the top of the card, read back by the answer (the handoffs quoted below cannot add repos). */
const HOLD_TASK_KEY = /^Hold task: ([A-Za-z][A-Za-z0-9]*-\d+)$/m;
const HELD_REPOS = /^Held repos: (.+)$/m;

/**
 * The untrusted input a run worked with (task VM-856): untrusted tasks it held or acted on (VM-844) and untrusted
 * integration results it read (`integration.called` with `untrusted`), one line each with why (VM-1538); empty = trusted.
 */
export function untrustedSources(
  repos: Pick<Repositories, 'tasks'> & Partial<Pick<Repositories, 'events'>>,
  run: Pick<Run, 'id' | 'task_ids'>,
): string[] {
  const out: string[] = [];
  const events = repos.events?.list({ run_id: run.id, limit: 5000, order: 'asc' }) ?? [];
  const taskIds = new Set([...run.task_ids, ...events.map((e) => e.task_id).filter((id): id is string => !!id)]);
  for (const id of taskIds) {
    const t = repos.tasks.get(id);
    if (t?.untrusted) out.push(`task ${t.key} (${t.source}${t.external_url ? `, ${t.external_url}` : ''})`);
  }
  const calls = new Set<string>();
  for (const e of events) {
    // An answer that reached the run: a result, or a tool's error text (VM-1306); refused or rate-limited calls did not.
    if (e.type !== 'integration.called' || e.data?.untrusted !== true) continue;
    if (!['ok', 'tool_error', 'error'].includes(String(e.data.status))) continue;
    const op = String(e.data.op);
    const target = typeof e.data.target === 'string' && e.data.target ? ` on ${e.data.target}` : '';
    // Why it is untrusted (VM-1538): the op's own verdict (e.g. a fork pull request's CI run), else its kind of answer.
    const why =
      typeof e.data.trust_reason === 'string' && e.data.trust_reason
        ? e.data.trust_reason
        : op.startsWith('mcp:')
          ? 'answers of an MCP server not marked trusted'
          : 'text from outside the project';
    calls.add(`integration ${String(e.data.integration)} ${op}${target} — ${why}`);
  }
  out.push(...[...calls].slice(0, 30));
  return out;
}

/** Run outcomes whose commits are merged (a failed run's partial work stays on its branch). */
export const MERGED_OUTCOMES: ReadonlySet<string> = new Set(['succeeded', 'stopped', 'limited']);
/** Events that record a run merge's outcome (a run with none never got its run-end merge, VM-2012). */
const MERGE_OUTCOME_EVENTS = [
  'run.merged',
  'run.merge_conflict',
  'run.merge_failed',
  'run.merge_held',
  'run.pr_opened',
];
/** An unmarked run (ended before the pending mark existed) counts only this long after its end. */
const RECOVER_UNMARKED_MS = 48 * 3_600_000;
/** How long a run merge waits for its node to come back before it fails visibly (VM-2265). */
export const MERGE_NODE_WAIT_MS = 15 * 60_000;

/** The run's node is offline, or its connection was lost during the merge (`NodeService` error reasons). */
function nodeAway(err: unknown): boolean {
  const reason = (err as { details?: { reason?: unknown } } | null)?.details?.reason;
  return reason === 'node_unavailable' || reason === 'node_disconnected';
}

export interface RepoMerge {
  repo: string;
  branch: string;
  base: string;
  result:
    | Exclude<MergeBranchResult, { status: 'refused' }>
    /** `refused`: the provider's own word that its rules forbid the merge (VM-2250), not a guess from the text. */
    | { status: 'error'; message: string; refused?: true }
    /** Integration `pull_request` (task VM-21): the branch went to a pull request. */
    | { status: 'pr_opened'; number: number; url: string; link: string }
    /** The secret scan before the merge (task VM-1133, `security.secret_scan: block`) kept the branch unmerged. */
    | { status: 'blocked'; message: string; findings: number }
    /** The run worked on untrusted input (task VM-856): the branch waits for the owner's approval. */
    | {
        status: 'held';
        message: string;
        sources: string[];
        /** Held for the pre-merge gate (VM-1702): its reasons; absent = held for untrusted input. */
        gate?: string[];
      };
  /** The merge task a conflict created (or the open one for this branch). */
  task?: string;
}

export interface MergeServiceOptions {
  repos: Pick<Repositories, 'config' | 'runs' | 'repos' | 'tasks' | 'projects'> &
    Partial<Pick<Repositories, 'gitLinks' | 'artifacts' | 'memory' | 'events' | 'inbox'>>;
  /** The run's system log (task VM-54): one `merge` entry per repo. */
  runLog?: Pick<RunLogService, 'record'>;
  git: Pick<GitProvider, 'capabilities' | 'mergeBranch' | 'deleteMergedBranch'> &
    Partial<Pick<GitProvider, 'openPullRequest' | 'commentIssue'>>;
  /** Providers per project (task 411); preferred over `git`. */
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  tasks: Pick<TaskService, 'create'> & Partial<Pick<TaskService, 'act' | 'waitPullRequest' | 'addNote'>>;
  /** Base URL of the web UI (`notifications.ui_url`) for links in pull request bodies (task VM-21). */
  uiUrl?: () => string | null;
  prompts?: Pick<PromptService, 'list' | 'put'>;
  events?: EventBus;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** A conflict created (or found) a merge task: parallel lanes involved pause until it is finished (task 475). */
  onConflict?: (run: Run, task: string, files: readonly string[]) => void;
  /**
   * Every branch of the run reached its merge branch (no conflict, no error; VM-480): lanes paused on a merge task the
   * run worked on resume now, not when a test run verifies the task. `bases` = the merge branches, e.g. `main`.
   */
  onMerged?: (run: Run, bases: readonly string[]) => void;
  /**
   * Node-side merge (task 333) for repos with their own credential (generic remotes, SPEC §17.33): merges in the
   * mirror of the run's node and pushes `base` with the remote credential. Without it those repos are not merged.
   */
  nodeMerge?: (run: Run, repo: Repo, input: Omit<MergeBranchInput, 'repo'>) => Promise<MergeBranchResult>;
  /**
   * `<service> does not answer` when the repo's git server is down (VM-3123, asked now unless known), null = it answers
   * or nobody watches it. A run merge then waits for {@link MergeService.serviceRecovered} (VM-3135).
   */
  serviceDown?: (repo: Repo) => Promise<string | null>;
  /** Whether a node is connected now: a merge its connection was lost under runs again at once if it is back. */
  nodeConnected?: (nodeId: string) => boolean;
  /** Overrides {@link MERGE_NODE_WAIT_MS} (tests). */
  nodeWaitMs?: number;
  /**
   * The project's commit identity (task VM-1337, config `git.identity`): author and committer of the merge commits
   * the master, the built-in provider or a node writes. Read per merge, so a change applies to the next one.
   */
  identity?: (projectId: string) => GitIdentity;
  /**
   * Secret scan before each merge (task VM-1133, `security.secret_scan`): `merge: false` keeps the branch unmerged
   * (status `blocked`); `scanned: false` = merged although the scan could not run (a warning, VM-3180). `allow` =
   * findings the owner allowed for this merge. Not for pull requests.
   */
  secretScan?: (
    run: Run,
    repo: Repo,
    branch: string,
    allow: readonly string[],
  ) => Promise<{ merge: true; note?: string; scanned?: false } | { merge: false; message: string; findings: number }>;
  /**
   * Opens the owner-only approval of a held merge (task VM-856, gate {@link MERGE_HOLD_GATE},
   * {@link MERGE_HOLD_OPTIONS}), linked to these tasks. Without it untrusted runs are held all the same.
   */
  hold?: (input: { project_id: string; title: string; context: string; task_ids: string[] }) => void;
  /** `git diff --stat` of the branch against its merge branch for the hold card (task VM-856); null = unknown. */
  diffStat?: (repo: Repo, branch: string) => Promise<string | null>;
  /**
   * The paths `sha` of `branch` changes against the merge base with its merge branch (task VM-1603: kept on the
   * task's merge record for later overlap checks); null = unknown. Read before the merge.
   */
  changedPaths?: (repo: Repo, branch: string, sha: string) => Promise<string[] | null>;
  /** The paths the whole `branch` changes against its merge base with the merge branch (VM-1702); null = unknown. */
  branchPaths?: (repo: Repo, branch: string) => Promise<string[] | null>;
  /** The project's `merge.pre_gate` (task VM-1696, read per merge); absent or without commands = no gate. */
  preGate?: (projectId: string) => PreGateConfig | null;
  /** A run's queued merge ran, whatever came out (VM-2736): its tasks in review may close without a test run. */
  onSettled?: (runId: string) => void;
  now?: () => number;
}

/** One commit a dev run's review asks to merge now (task VM-1603). */
export interface IntegrateItem {
  repo: string;
  sha: string;
}

/**
 * Merge again some repos of a run: after the owner allowed what the secret scan found (task VM-1133) or approved a
 * held merge (task VM-856). `approved`: no hold for untrusted input (the owner saw it).
 */
interface Again {
  repos: readonly string[];
  allow: readonly string[];
  approved: boolean;
  /** The rest of a merge that waited (its node VM-2265, a git server VM-3135): the repos its earlier tries settled. */
  settled?: readonly string[];
  /** With `settled`: the merge at the run's end (repos merged on review are announced with it). */
  runEnd?: boolean;
}

/** What a run merge waits for. */
interface MergeWait {
  /** Its node is away (VM-2265): when it runs a last time and fails visibly if it still is (epoch ms). */
  deadline?: number;
  /** A git server does not answer (VM-3135), in {@link MergeServiceOptions.serviceDown}'s words: no time limit. */
  service?: string;
}

/** A run merge waiting for its node or a git server; its mark on the run survives a restart. */
interface WaitingMerge extends MergeWait {
  run: Run;
  again: Again;
  timer: NodeJS.Timeout | undefined;
}

/** Takes a repo that is merged later: its node is away, or `service` does not answer. False = it cannot wait. */
type TakeWait = (repo: string, service?: string) => boolean;

/** A repo whose branch is held for the owner (task VM-856). */
interface Held {
  repo: Repo;
  branch: string;
  commits: Run['commits'];
}

/** What a workspace terminal pushed when it ended (task 495). */
export interface TerminalPush {
  id: string;
  project_id: string;
  node_id: string;
  pushed: readonly { repo: string; branch: string; commits: number }[];
}

/** A scan that threw: merged with a warning, never logged as ok (VM-3180). */
const scanFailed = (err: unknown) =>
  ({ merge: true, note: `secret scan failed: ${String(err)}`, scanned: false }) as const;

export class MergeService {
  private readonly queue = new Map<string, Promise<unknown>>();
  /** Ids of workspace terminals being merged (not runs: no run link on their events). */
  private readonly terminals = new Set<string>();
  /** Merges waiting for their node (VM-2265) or a git server (VM-3135) by the id of their mark. */
  private readonly waiting = new Map<string, WaitingMerge>();
  /** Counts the recoveries of outside services: one during a merge would be missed by its wait. */
  private recoveries = 0;
  private closed = false;

  constructor(private readonly opts: MergeServiceOptions) {}

  /**
   * Merges the branches a workspace terminal pushed (SPEC §14.1, decision 66, task 495) like an ended chat: queued with
   * the project's run merges, fast-forward or merge commit, branch deleted, conflicts become merge tasks.
   */
  afterTerminal(t: TerminalPush): Promise<RepoMerge[]> {
    const pushed = t.pushed.filter((p) => p.commits > 0);
    if (pushed.length === 0) return Promise.resolve([]);
    const pseudo = {
      id: t.id,
      project_id: t.project_id,
      node_id: t.node_id,
      mode: 'chat',
      status: 'succeeded',
      task_ids: [],
      branches: Object.fromEntries(pushed.map((p) => [p.repo, p.branch])),
      commits: pushed.flatMap((p) => Array.from({ length: p.commits }, () => ({ repo: p.repo, sha: '', message: '' }))),
    } as unknown as Run;
    this.terminals.add(t.id);
    const done = this.afterRun(pseudo);
    void done.finally(() => this.terminals.delete(t.id)).catch(() => undefined);
    return done;
  }

  /** Queues the merge of an ended run (one project at a time); resolves with what happened per repo. */
  afterRun(run: Run): Promise<RepoMerge[]> {
    return this.queueMerge(run);
  }

  /**
   * The run-end merge of repos whose push came after the end of the run (VM-3143: its git server was away): only these,
   * as the end merged the others already. The caller has put their branch and commits on the run.
   */
  afterLatePush(run: Run, repos: readonly string[]): Promise<RepoMerge[]> {
    // A merge of the run that waits for its node or a server reads the run again when it goes on: it takes them.
    const waiting = [...this.waiting.values()].filter((w) => w.run.id === run.id).flatMap((w) => w.again.repos);
    const late = repos.filter((r) => !waiting.includes(r));
    if (!late.length) return Promise.resolve([]);
    // What the reviews merged is announced once: with this merge, unless one at the end did it or will.
    const announced =
      !!(this.opts.repos.runs.get(run.id) as Run | undefined)?.stamps?.merge_pending?.length ||
      !!this.opts.repos.events?.list({ run_id: run.id, type: 'run.integrated', limit: 1 }).length;
    return this.queueMerge(run, { repos: late, allow: [], approved: false, settled: [], runEnd: !announced });
  }

  /**
   * Queues a run merge with its intent written on the run first (`stamps.merge_pending`, VM-2012), removed when the
   * merge ran: a master restart in between queues it again ({@link recoverPending}).
   */
  private queueMerge(run: Run, again?: Again): Promise<RepoMerge[]> {
    return this.runMarked(run, this.markPending(run, again), again);
  }

  /**
   * Queues a marked merge. Repos whose node is away (VM-2265) or whose git server does not answer (VM-3135) wait: the
   * mark stays, cut down to them, and the merge runs again when the node or the server is back, for a node a last time
   * at the deadline. Everything else settles the mark.
   */
  private runMarked(run: Run, id: string | null, again?: Again, before: MergeWait = {}): Promise<RepoMerge[]> {
    return this.enqueue(run.project_id, async () => {
      const away: string[] = [];
      const unanswered: string[] = [];
      let service: string | undefined;
      const recoveries = this.recoveries;
      // A master that shuts down cuts off its nodes: never the last try.
      const nodeMayWait = () =>
        !!run.node_id && (this.closed || before.deadline === undefined || Date.now() < before.deadline);
      const take: TakeWait = (repo, down) => {
        if (id === null || (!down && !nodeMayWait())) return false;
        (down ? unanswered : away).push(repo);
        service ??= down;
        return true;
      };
      let out: RepoMerge[] = [];
      try {
        out = await this.merge(run, again, take);
        return out;
      } finally {
        const rest: Again = {
          repos: [...away, ...unanswered],
          allow: again?.allow ?? [],
          // Only merges past the holds for untrusted input and the pre-merge gate get as far as the node. An outage is
          // found before them, and keeps the gate from reading the paths: they are judged again.
          approved: unanswered.length === 0 || again?.approved === true,
          settled: [...(again?.settled ?? []), ...out.map((m) => m.repo)],
          runEnd: !again || again.runEnd === true,
        };
        const waits =
          id !== null &&
          rest.repos.length > 0 &&
          this.keepWaiting(run, id, rest, { away, unanswered, service }, before);
        if (id && !waits) this.clearPending(run.id, id);
        // The server came back while this merge still ran.
        else if (id && service && recoveries !== this.recoveries) this.resume(id);
      }
    });
  }

  /** Keeps the mark for the rest of a merge until it can go on; false = the run or its mark is gone. */
  private keepWaiting(
    run: Run,
    id: string,
    again: Again,
    why: { away: readonly string[]; unanswered: readonly string[]; service: string | undefined },
    before: MergeWait,
  ): boolean {
    const pending = (this.opts.repos.runs.get(run.id) as Run | undefined)?.stamps?.merge_pending;
    if (!pending?.some((p) => p.id === id)) return false;
    const mark = {
      id,
      repos: [...again.repos],
      allow: [...again.allow],
      approved: again.approved,
      settled: [...(again.settled ?? [])],
      run_end: again.runEnd === true,
    };
    this.opts.repos.runs.update(run.id, {
      stamps: { merge_pending: pending.map((p) => (p.id === id ? { ...mark, at: p.at } : p)) },
    });
    if (this.closed) return true;
    const waitMs = this.opts.nodeWaitMs ?? MERGE_NODE_WAIT_MS;
    const wait: MergeWait = { ...(why.service ? { service: why.service } : {}) };
    let timer: NodeJS.Timeout | undefined;
    if (why.away.length) {
      wait.deadline = before.deadline ?? Date.now() + waitMs;
      timer = setTimeout(() => this.resume(id), Math.max(0, wait.deadline - Date.now()));
      timer.unref();
    }
    this.waiting.set(id, { run, again, ...wait, timer });
    const log = (repos: readonly string[], what: string) =>
      this.opts.runLog?.record(run.id, { step: 'merge', state: 'warn', detail: `${repos.join(', ')}: ${what}` });
    if (why.away.length && before.deadline === undefined) {
      log(
        why.away,
        `the run's node is not connected; the merge runs when it is back ` +
          `(it fails after ${Math.round(waitMs / 60_000)} min)`,
      );
    }
    if (why.service && why.service !== before.service) {
      log(why.unanswered, `${why.service}; the merge waits and runs by itself when it is back`);
    }
    if (why.away.length && run.node_id && this.opts.nodeConnected?.(run.node_id)) this.resume(id);
    return true;
  }

  /** Queues a waiting merge again. */
  private resume(id: string): void {
    const w = this.waiting.get(id);
    if (!w || this.closed) return;
    clearTimeout(w.timer);
    // Queued before it stops waiting, so the project stays `busy`.
    const done = this.runMarked(w.run, id, w.again, w);
    this.waiting.delete(id);
    void done.catch((err: unknown) =>
      this.opts.log?.('a run merge that waited failed', { run_id: w.run.id, error: String(err) }),
    );
  }

  /** A node connected: the merges waiting for it run now (VM-2265). */
  nodeConnected(nodeId: string): void {
    for (const [id, w] of [...this.waiting]) if (w.deadline !== undefined && w.run.node_id === nodeId) this.resume(id);
  }

  /** An outside service answers again (`service.recovered`): merges waiting for one run now, or go on waiting (VM-3135). */
  serviceRecovered(): void {
    this.recoveries++;
    for (const [id, w] of [...this.waiting]) if (w.service) this.resume(id);
  }

  /** The master shuts down: merges cut off from their node from now on keep their mark for the next process. */
  close(): void {
    this.closed = true;
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear();
  }

  private markPending(run: Run, again?: Again): string | null {
    if (this.terminals.has(run.id)) return null;
    const stored = this.opts.repos.runs.get(run.id) as Run | undefined;
    if (!stored) return null;
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const entry = {
      id,
      at: new Date(this.opts.now?.() ?? Date.now()).toISOString(),
      ...(again ? { repos: [...again.repos], allow: [...again.allow], approved: again.approved } : {}),
      ...(again?.settled ? { settled: [...again.settled], run_end: again.runEnd === true } : {}),
    };
    this.opts.repos.runs.update(run.id, {
      stamps: { merge_pending: [...(stored.stamps?.merge_pending ?? []), entry].slice(-50) },
    });
    return id;
  }

  private clearPending(runId: string, id: string): void {
    const stored = this.opts.repos.runs.get(runId) as Run | undefined;
    const pending = stored?.stamps?.merge_pending;
    if (!pending?.some((p) => p.id === id)) return;
    const rest = pending.filter((p) => p.id !== id);
    this.opts.repos.runs.update(
      runId,
      rest.length ? { stamps: { merge_pending: rest } } : { unstamp: ['merge_pending'] },
    );
    try {
      this.opts.onSettled?.(runId);
    } catch (err) {
      this.opts.log?.('after-merge work failed', { run_id: runId, error: String(err) });
    }
  }

  /**
   * After a master restart (VM-2012): queues the run merges the previous process had not finished — the ones marked
   * pending on their run, and (runs from before the mark) a run that ended with work within
   * {@link RECOVER_UNMARKED_MS} and has no merge outcome event at all. A repeated merge answers `up_to_date`.
   * Returns how many merges it queued.
   */
  recoverPending(): number {
    const { repos } = this.opts;
    const now = this.opts.now?.() ?? Date.now();
    let queued = 0;
    const marked = repos.runs.list({ merge_pending: true }) as Run[];
    const recent = repos.runs.list({ ended_since: new Date(now - RECOVER_UNMARKED_MS).toISOString() }) as Run[];
    for (const run of [...marked, ...recent.filter((r) => !marked.some((m) => m.id === r.id))]) {
      if (!MERGED_OUTCOMES.has(run.status)) continue;
      const pending = run.stamps?.merge_pending ?? [];
      for (const p of pending) {
        if (this.waiting.has(p.id)) continue;
        const again = p.repos
          ? {
              repos: p.repos,
              allow: p.allow ?? [],
              approved: p.approved === true,
              ...(p.settled ? { settled: p.settled, runEnd: p.run_end === true } : {}),
            }
          : undefined;
        void this.runMarked(run, p.id, again).catch((err: unknown) =>
          this.opts.log?.('recovered run merge failed', { run_id: run.id, error: String(err) }),
        );
        queued++;
      }
      if (pending.length || !run.ended_at || now - Date.parse(run.ended_at) > RECOVER_UNMARKED_MS) continue;
      if (!Object.keys(run.branches ?? {}).length || !(run.commits ?? []).length) continue;
      const outcomes = repos.events?.list({ run_id: run.id, types: MERGE_OUTCOME_EVENTS, limit: 1 }) ?? [];
      if (outcomes.length || !repos.events) continue;
      void this.afterRun(run).catch((err: unknown) =>
        this.opts.log?.('recovered run merge failed', { run_id: run.id, error: String(err) }),
      );
      queued++;
    }
    return queued;
  }

  /**
   * Merges the commits a dev run's review names into their merge branches now (task VM-1603), queued with the
   * project's other merges; resolves with what happened per repo. Merged repos are recorded on the task and published
   * as `task.merged` by the queued job itself, so a review that gave up waiting finds them on its retry
   * (`up_to_date`).
   */
  integrateTask(run: Run, task: Task, items: readonly IntegrateItem[]): Promise<TaskIntegration[]> {
    const asked = this.opts.now?.() ?? Date.now();
    return this.enqueue(run.project_id, () => this.integrate(run, task, items, asked));
  }

  /** Runs `job` after the project's queued merges (one project at a time). */
  private enqueue<T>(projectId: string, job: () => Promise<T>): Promise<T> {
    const prev = this.queue.get(projectId) ?? Promise.resolve();
    const next = prev.then(job);
    const settled = next.catch(() => undefined);
    this.queue.set(projectId, settled);
    void settled.then(() => {
      if (this.queue.get(projectId) === settled) this.queue.delete(projectId);
    });
    return next;
  }

  /**
   * Merges one repo of an ended run again (task VM-1133: the owner allowed the secret scan's findings), queued with
   * the project's merges; `allow` = the accepted fingerprints. Resolves with the merge (empty when nothing to do).
   */
  mergeAgain(runId: string, repo: string, allow: readonly string[]): Promise<RepoMerge[]> {
    const run = this.opts.repos.runs.get(runId) as Run | undefined;
    if (!run) return Promise.resolve([]);
    // An active run's block came from a per-task merge (VM-1603): the scan accepts the allowance for this run's later
    // merges of the repo (VM-1635), so the task's next review or the run-end merge takes it, without a second card.
    if (!MERGED_OUTCOMES.has(run.status)) {
      this.opts.runLog?.record(run.id, {
        step: 'merge',
        state: 'ok',
        detail: `${repo}: the owner allowed the merge the secret scan stopped; merged with the next review or at the run end`,
      });
      return Promise.resolve([]);
    }
    // Reached only after the owner saw the run (a held merge is approved before its secret scan runs).
    return this.queueMerge(run, { repos: [repo], allow, approved: true });
  }

  /**
   * Whether merges of the project are queued, running or waiting for their node or git server (task VM-183: a
   * concurrent test session waits for them).
   */
  busy(projectId: string): boolean {
    return this.queue.has(projectId) || [...this.waiting.values()].some((w) => w.run.project_id === projectId);
  }

  /** Waits for queued merges (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.queue.values()]);
  }

  /** The provider a repo is merged on (VM-3117: its own host, else the project's). */
  private gitOf(repo: Repo) {
    return this.opts.gitFor ? repoGit(this.opts.gitFor, repo) : this.opts.git;
  }

  /**
   * What a failed try means (VM-3135): `wait` = the repo's git server does not answer and the merge waits for it;
   * `retry` = it answers again after a short cut; null = the failure stands (also the server's own refusal).
   */
  private async afterFailure(
    repo: Repo,
    message: string,
    first: boolean,
    wait: TakeWait | undefined,
  ): Promise<'wait' | 'retry' | null> {
    if (!this.opts.serviceDown || mergeRefusedByRemote(message)) return null;
    const down = await this.down(repo);
    if (down) return wait?.(repo.name, down) ? 'wait' : null;
    return first && looksLikeOutage(message) ? 'retry' : null;
  }

  private async down(repo: Repo): Promise<string | null> {
    return (await this.opts.serviceDown?.(repo).catch(() => null)) ?? null;
  }

  /** `wait` takes a repo that cannot be merged now: true = it is merged later and not in the answer. */
  private async merge(run: Run, again?: Again, wait?: TakeWait): Promise<RepoMerge[]> {
    const { repos } = this.opts;
    if (!MERGED_OUTCOMES.has(run.status)) return [];
    const nodeMerge = this.opts.nodeMerge;
    if (!nodeMerge && !repos.repos.list(run.project_id).some((r) => canMerge(this.gitOf(r)))) return [];
    const fresh = (repos.runs.get(run.id) as Run | undefined) ?? run;
    const project = repos.projects.get(run.project_id);
    if (!project) return [];
    const out: RepoMerge[] = [];
    // A git server that does not answer (VM-3135): the whole merge waits before anything is judged. The secret scan would
    // block what it cannot fetch, and the pre-merge gate would see no paths.
    const todo = repos.repos
      .list(project.id)
      .filter((r) => !again || again.repos.includes(r.name))
      .filter((r) => !r.readonly && r.role !== 'reference' && fresh.branches?.[r.name])
      .filter((r) => (fresh.commits ?? []).some((c) => c.repo === r.name));
    for (const repo of this.opts.serviceDown && wait ? todo : []) {
      const down = await this.down(repo);
      if (down && todo.map((r) => wait!(r.name, down)).some(Boolean)) return [];
    }
    // Untrusted input (task VM-856): what the run read from outside holds its merges for the owner.
    const sources = again?.approved || this.terminals.has(run.id) ? [] : untrustedSources(repos, fresh);
    // The pre-merge gate (VM-1702): untrusted input holds first; an approved merge (the owner's card) is not gated again.
    const gate = again?.approved || this.terminals.has(run.id) || sources.length ? [] : await this.gateReasons(fresh);
    const held: Held[] = [];
    let waits = false;
    for (const repo of repos.repos.list(project.id)) {
      if (again && !again.repos.includes(repo.name)) continue;
      const branch = fresh.branches?.[repo.name];
      const commits = (fresh.commits ?? []).filter((c) => c.repo === repo.name);
      if (!branch || commits.length === 0 || repo.readonly || repo.role === 'reference') continue;
      const git = this.gitOf(repo);
      const mergeBranch = git.capabilities.merge ? git.mergeBranch?.bind(git) : undefined;
      const pulls = Boolean(git.capabilities.pullRequests && git.openPullRequest);
      // Generic remotes (own credential, task 332) merge on the run's node (task 333), the others on the provider.
      // SSH remotes (deploy key, task 323) are never on the provider's http API either.
      const generic = Boolean(repo.credential) || isSshRemote(repo.remote);
      // A provider merge runs with the master's admin identity: only on repos the project may reach (task 414).
      const remote = generic || !repo.provider_access ? null : remoteName(repo);
      const pr = repo.integration === 'pull_request' && pulls && !this.terminals.has(run.id);
      if (generic ? !nodeMerge : !remote || (!mergeBranch && !pr)) continue;
      const keys = fresh.task_ids.map((id) => repos.tasks.get(id)?.key).filter(Boolean);
      // Integration `pull_request` (SPEC §17.13, task VM-21): a pull request for the owner instead of a merge.
      if (pr && remote) {
        let merge = await this.openPullRequest(git, fresh, repo, remote, branch);
        if (merge.result.status === 'error') {
          const next = await this.afterFailure(repo, merge.result.message, true, wait);
          if (next === 'wait') {
            waits = true;
            continue;
          }
          if (next === 'retry') merge = await this.openPullRequest(git, fresh, repo, remote, branch);
        }
        this.publish(fresh, merge);
        out.push(merge);
        continue;
      }
      if (sources.length || gate.length) {
        held.push({ repo, branch, commits });
        continue;
      }
      const title = `Merge ${branch} into ${repo.merge_to}${keys.length ? ` (${keys.join(', ')})` : ''}`;
      let result: RepoMerge['result'] | null = null;
      // Secret scan first (task VM-1133): a block keeps the branch as it is.
      const verdict = this.opts.secretScan
        ? await this.opts.secretScan(fresh, repo, branch, again?.allow ?? []).catch(scanFailed)
        : null;
      if (verdict && !verdict.merge) {
        const merge: RepoMerge = {
          repo: repo.name,
          branch,
          base: repo.merge_to,
          result: { status: 'blocked', message: verdict.message, findings: verdict.findings },
        };
        this.publish(fresh, merge);
        out.push(merge);
        continue;
      }
      if (verdict?.note && !this.terminals.has(run.id)) {
        this.opts.runLog?.record(run.id, {
          step: 'merge',
          state: verdict.scanned === false ? 'warn' : 'ok',
          detail: `${branch} (${repo.name}) ${verdict.note}`,
        });
      }
      const identity = this.opts.identity?.(run.project_id);
      const input = { head: branch, base: repo.merge_to, title, deleteHead: true, ...(identity ? { identity } : {}) };
      let later = false;
      for (let first = true; !result && !later; first = false) {
        try {
          const r = generic
            ? await this.mergeOnNode(fresh, repo, input, commits[0]?.sha)
            : await mergeBranch!({ repo: remote!, ...input });
          result = r.status === 'refused' ? { status: 'error', message: r.message, refused: true } : r;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const away = generic && nodeAway(err);
          const next = away ? (wait?.(repo.name) ? 'wait' : null) : await this.afterFailure(repo, message, first, wait);
          if (next === 'wait') later = true;
          else if (next === null) result = { status: 'error', message };
        }
      }
      if (!result) {
        waits = true;
        continue;
      }
      const merge: RepoMerge = { repo: repo.name, branch, base: repo.merge_to, result };
      // Nothing left after the per-task merges (VM-1605): providers keep a head they did not merge, so the run branch
      // is dropped here (once `merge_to` contains it; builtin and node merges dropped it already).
      if (result.status === 'up_to_date' && remote && git.deleteMergedBranch && !this.terminals.has(run.id)) {
        try {
          await git.deleteMergedBranch({ repo: remote, branch, base: repo.merge_to });
        } catch (err) {
          merge.result = { ...result, cleanup: err instanceof Error ? err.message : String(err) };
        }
      }
      // The remote refused the merge (VM-2183: branch protection, rulesets, a credential without push to merge_to): a
      // blocked merge task the run's review tasks wait for, a note on them and one inbox item per repo.
      if (
        result.status === 'error' &&
        !this.terminals.has(run.id) &&
        (result.refused || mergeRefusedByRemote(result.message))
      ) {
        merge.task = this.mergeRefused(fresh, repo, branch, result.message, keys);
      }
      if (result.status === 'conflict') {
        merge.task = this.conflictTask(fresh, repo, branch, result.files, keys);
        try {
          this.opts.onConflict?.(fresh, merge.task, result.files);
        } catch (err) {
          this.opts.log?.('pausing lanes after a merge conflict failed', {
            run_id: run.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.publish(fresh, merge);
      out.push(merge);
      // Conflict branch cleanup (task 300) needs the provider; on generic remotes the old branch stays.
      if (
        remote &&
        (result.status === 'fast_forward' || result.status === 'merged' || result.status === 'up_to_date')
      ) {
        await this.cleanupConflictBranches(fresh, repo, remote, branch, git);
      }
    }
    if (held.length) out.push(...(await this.hold(fresh, held, sources, gate)));
    this.markLanded(fresh, out);
    // Repos still wait for their node (VM-2265) or git server (VM-3135): this merge is announced once, after its last repo.
    if (waits) return out;
    const all = again?.settled?.length ? [...this.settledBefore(fresh, again.settled), ...out] : out;
    this.publishIntegrated(fresh, all, again && !again.runEnd ? [] : this.mergedOnReview(fresh));
    const ok = (m: RepoMerge) => ['fast_forward', 'merged', 'up_to_date'].includes(m.result.status);
    if (out.length > 0 && all.every(ok) && !this.terminals.has(run.id)) {
      try {
        this.opts.onMerged?.(fresh, [...new Set(all.map((m) => m.base))]);
      } catch (err) {
        this.opts.log?.('resuming lanes after a merge failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return out;
  }

  /**
   * A merge on the run's node. A run branch that is gone although the merge branch has the run's newest commit was
   * merged before: the node finished while the master went down, so its answer was lost (VM-2265).
   */
  private async mergeOnNode(
    run: Run,
    repo: Repo,
    input: Omit<MergeBranchInput, 'repo'>,
    newest: string | undefined,
  ): Promise<MergeBranchResult> {
    const nodeMerge = this.opts.nodeMerge!;
    const r = await nodeMerge(run, repo, input);
    if (r.status !== 'missing' || !newest || isSshRemote(repo.remote)) return r;
    try {
      const again = await nodeMerge(run, repo, { ...input, sha: newest });
      return again.status === 'up_to_date' ? again : r;
    } catch (err) {
      // A node too old for a commit keeps the first answer; one that went away is waited for.
      if (nodeAway(err)) throw err;
      return r;
    }
  }

  /** The outcomes of the repos a merge settled before it waited: the newest event of each (VM-2265). */
  private settledBefore(run: Run, names: readonly string[]): RepoMerge[] {
    const newest = new Map<string, RepoMerge>();
    const events =
      this.opts.repos.events?.list({ run_id: run.id, types: MERGE_OUTCOME_EVENTS, limit: 1000, order: 'asc' }) ?? [];
    for (const e of events) {
      const m = e.data as unknown as RepoMerge | null;
      if (m?.result && names.includes(m.repo)) newest.set(m.repo, m);
    }
    return [...newest.values()];
  }

  /** Records the repos whose run-end merge reached the merge branch (`stamps.landed_repos`, VM-2736). */
  private markLanded(run: Run, merges: readonly RepoMerge[]): void {
    const landed = merges
      .filter((m) => ['fast_forward', 'merged', 'up_to_date'].includes(m.result.status))
      .map((m) => m.repo);
    if (!landed.length || this.terminals.has(run.id)) return;
    const before = (this.opts.repos.runs.get(run.id) as Run | undefined)?.stamps?.landed_repos ?? [];
    this.opts.repos.runs.update(run.id, { stamps: { landed_repos: [...new Set([...before, ...landed])] } });
  }

  /**
   * Holds the branches of a run that worked on untrusted input (task VM-856): one hold task the run's review tasks
   * depend on (so no test run verifies work that is not on the merge branch) and one owner-only approval card.
   */
  private async hold(
    run: Run,
    held: readonly Held[],
    sources: readonly string[],
    gate: readonly string[] = [],
  ): Promise<RepoMerge[]> {
    const { repos } = this.opts;
    const tasks = run.task_ids.map((id) => repos.tasks.get(id)).filter((t): t is Task => !!t);
    const keys = tasks.map((t) => t.key);
    const branches = held.map((h) => `\`${h.branch}\` (${h.repo.name})`).join(', ');
    // Untrusted input wins: the gate (VM-1702) holds only trusted runs, so one card says one reason.
    const gated = !sources.length && gate.length > 0;
    const run_ = `Run ${run.id} (${run.mode}${keys.length ? `, ${keys.join(', ')}` : ''})`;
    const hold = this.opts.tasks.create(
      run.project_id,
      {
        title: gated ? gateHoldTaskTitle(run.id) : `Owner review before merging run ${run.id} (untrusted input)`,
        type: 'merge',
        priority: 0,
        status: 'backlog',
        // Untrusted (VM-844): no run starts it and nobody but the owner or a controller makes it ready (the gate's
        // hold too, VM-1702: until the gate run settles it, the owner's card does).
        untrusted: true,
        description: gated
          ? `${run_} changes what the project's pre-merge gate (\`merge.pre_gate\`) covers, so VibeMachine did not ` +
            `merge ${branches}. The owner decides on the approval card in the inbox: **Merge** merges the branches and ` +
            'completes this task, **Decline** leaves them unmerged.\n\n' +
            `Why the gate applies:\n${gate.map((g) => `- ${g}`).join('\n')}`
          : `${run_} worked on untrusted input, so ` +
            `VibeMachine did not merge ${branches}. The owner reviews the diff on the approval card in the inbox: ` +
            '**Merge** merges the branches and completes this task, **Decline** leaves them unmerged.\n\n' +
            `Untrusted sources:\n${sources.map((s) => `- ${s}`).join('\n')}`,
        acceptance: ['the owner approved or declined the merge on the inbox card'],
        labels: gated ? ['merge', 'pre-gate'] : ['merge', 'untrusted'],
        allow_duplicate: true,
      },
      { kind: 'controller', actor: 'system' },
    );
    this.waitForMerge(run, hold);
    if (gated) {
      this.markGate(run, hold, {
        state: 'pending',
        hold: hold.key,
        run_id: run.id,
        reasons: [...gate],
        commands: [...(this.preGateOf(run.project_id)?.commands ?? [])],
        tests: null,
        held_at: hold.created_at,
        settled_at: null,
        by: null,
      });
    }
    const context = await this.holdContext(run, held, sources, tasks, hold, gated ? gate : []);
    try {
      this.opts.hold?.({
        project_id: run.project_id,
        title: gated ? gateHoldTitle(run.id) : holdTitle(run.id),
        context,
        task_ids: [hold.id, ...tasks.map((t) => t.id)],
      });
    } catch (err) {
      this.opts.log?.('the held merge card could not be raised', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return held.map((h) => {
      const m: RepoMerge = {
        repo: h.repo.name,
        branch: h.branch,
        base: h.repo.merge_to,
        result: gated
          ? {
              status: 'held',
              message: `held for the pre-merge gate: ${gate.join('; ')}`,
              sources: [],
              gate: [...gate],
            }
          : {
              status: 'held',
              message: `held for the owner's review: the run worked on untrusted input (${sources.length} source(s))`,
              sources: [...sources],
            },
        task: hold.key,
      };
      this.publish(run, m);
      return m;
    });
  }

  /** The project's pre-merge gate (VM-1702); null = none (no commands, or the config cannot be read). */
  private preGateOf(projectId: string): PreGateConfig | null {
    try {
      const cfg = this.opts.preGate?.(projectId);
      return cfg?.commands.length ? cfg : null;
    } catch {
      return null;
    }
  }

  /**
   * Writes the gate state (VM-1700) on the hold task and the run's tasks: `patch` over what the hold task has (a
   * pending gate's record), so the result keeps the reasons and the hold time. Returns the record written.
   */
  private markGate(run: Run, hold: Task, patch: Partial<TaskPreGate>): TaskPreGate | null {
    const { repos } = this.opts;
    const base = repos.tasks.get(hold.id)?.pre_gate ?? null;
    const gate: TaskPreGate = {
      state: 'pending',
      hold: hold.key,
      run_id: run.id,
      reasons: [],
      commands: [],
      tests: null,
      held_at: hold.created_at,
      settled_at: null,
      by: null,
      ...base,
      ...patch,
    };
    for (const id of [hold.id, ...run.task_ids]) {
      try {
        if (repos.tasks.get(id)) repos.tasks.update(id, { pre_gate: gate });
      } catch (err) {
        this.opts.log?.('pre-merge gate: could not record the gate on a task', {
          task_id: id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return gate;
  }

  /**
   * Why a run's branches need the pre-merge gate before its run-end merge (VM-1702): `merge.pre_gate` over the paths
   * each writable repo's branch changes and the run's task count; empty = merge now. Paths that cannot be read
   * (an SSH remote, a failed fetch) count as none: the gate judges what it can see.
   */
  private async gateReasons(run: Run): Promise<string[]> {
    const cfg = this.preGateOf(run.project_id);
    if (!cfg) return [];
    const lists: string[][] = [];
    for (const repo of this.opts.repos.repos.list(run.project_id)) {
      const branch = run.branches?.[repo.name];
      if (!branch || repo.readonly || repo.role === 'reference') continue;
      if (!(run.commits ?? []).some((c) => c.repo === repo.name)) continue;
      lists.push((await this.opts.branchPaths?.(repo, branch).catch(() => null)) ?? []);
    }
    return preGateDecision(cfg, { paths: lists.flat(), tasks: run.task_ids.length }).reasons;
  }

  /** The hold card: held repos with their commits and diff stat, untrusted sources, summary, tasks with handoffs. */
  private async holdContext(
    run: Run,
    held: readonly Held[],
    sources: readonly string[],
    tasks: readonly Task[],
    hold: Task,
    gate: readonly string[] = [],
  ): Promise<string> {
    const parts: string[] = [
      gate.length
        ? `Run ${run.id} (${run.mode}, ${run.status}) changes what the pre-merge gate covers. Its branches were **not ` +
          'merged**: run the gate commands (`merge.pre_gate.commands`) on them merged with the merge branch, or check ' +
          'the tests in the handoffs below, before you merge. The next test run runs them too and merges or sends back.'
        : `Run ${run.id} (${run.mode}, ${run.status}) worked on untrusted input. Its branches were **not merged**: ` +
          'review the diff below (or `git diff <merge branch>...<branch>` in the repo) before you merge. Text from ' +
          'outside may have steered the agent; look for changes the tasks do not ask for (CI, scripts, permissions, ' +
          'secrets, dependencies, network calls).',
      // Read back by the answer: early, so a long card cut at its size limit keeps it.
      `Hold task: ${hold.key}\nHeld repos: ${held.map((h) => h.repo.name).join(', ')}`,
      gate.length
        ? `## Why the gate applies\n${gate.map((g) => `- ${g}`).join('\n')}`
        : `## Untrusted sources\n${sources.map((s) => `- ${s}`).join('\n')}`,
    ];
    const diff: string[] = [];
    for (const h of held) {
      const stat = await this.opts.diffStat?.(h.repo, h.branch).catch(() => null);
      diff.push(
        `- repo \`${h.repo.name}\` branch \`${h.branch}\` into \`${h.repo.merge_to}\`: ${h.commits.length} commit(s)\n` +
          h.commits
            .slice(0, 20)
            .map(
              (c) =>
                `  - ${c.sha ? `\`${c.sha.slice(0, 12)}\` ` : ''}${(c.message ?? '').split('\n')[0]!.slice(0, 160)}`,
            )
            .join('\n') +
          (h.commits.length > 20 ? `\n  - … ${h.commits.length - 20} more` : '') +
          (stat?.trim() ? `\n\n\`\`\`\n${clip(stat.trim(), 4000)}\n\`\`\`` : ''),
      );
    }
    parts.push(`## Diff summary\n${diff.join('\n')}`);
    const summary = runSummaryText(this.opts.repos, run);
    if (summary?.trim()) parts.push(`## Run summary\n${clip(summary.trim(), 3000)}`);
    if (tasks.length) {
      parts.push(
        '## Tests and gate (from the handoffs)\n' +
          tasks
            .map(
              (t) =>
                `### ${t.key} (${t.status})${t.untrusted ? ' — untrusted' : ''}\n` +
                (t.handoff?.trim() ? clip(t.handoff.trim(), 3000) : '(no handoff)'),
            )
            .join('\n\n'),
      );
    }
    return parts.join('\n\n');
  }

  /**
   * Settles a pre-gate hold (task VM-1704) with the gate's result: `passed` completes the hold task and merges the
   * run's held branches (queued like the owner's Merge; the secret scan still runs, no second gate); `failed` merges
   * nothing, cancels the hold task and sends the run's review tasks back with the failures (those naming the task
   * first) and where the unmerged work is. Publishes `run.pre_gate`. `by` = who reported (owner or `run:<id>`).
   */
  async settleGate(
    hold: Task,
    report: PreGateReport,
    by: Extract<TaskActor, { kind: 'owner' | 'run' }>,
  ): Promise<{ merges: RepoMerge[]; rejected: string[] }> {
    const { repos } = this.opts;
    const runId = gateHoldRun(hold);
    const run = runId ? (repos.runs.get(runId) as Run | undefined) : undefined;
    if (!run) throw new Error(`${hold.key} is not a pending pre-merge gate hold`);
    const failures = report.failures ?? [];
    const counts = report.tests ? ` (${report.tests.passed} passed, ${report.tests.failed} failed)` : '';
    const summary = `pre-merge gate of run ${run.id}: ${report.result}${counts}`;
    const at = new Date(this.opts.now?.() ?? Date.now()).toISOString();
    const gate = this.markGate(run, hold, {
      state: report.result,
      tests: report.tests ?? null,
      settled_at: at,
      by: by.actor,
    });
    // The merge step's line (VM-1700) in the held run's log, and in the reporting test run's.
    const line = gate ? preGateLine(gate) : summary;
    const held = gate ? Date.parse(at) - Date.parse(gate.held_at) : NaN;
    const detail = `${line}; run ${run.id}, hold ${hold.key}${Number.isFinite(held) ? `, held ${Math.max(0, Math.round(held / 60_000))} min` : ''}`;
    const state = report.result === 'passed' ? 'ok' : 'failed';
    this.opts.runLog?.record(run.id, { step: 'merge', state, detail });
    if (by.kind === 'run' && by.runId !== run.id) {
      this.opts.runLog?.record(by.runId, { step: 'merge', state, detail });
    }
    this.opts.events?.publish({
      type: 'run.pre_gate',
      actor: by.kind === 'owner' ? 'owner' : by.actor,
      project_id: run.project_id,
      run_id: run.id,
      task_id: hold.id,
      summary: `${hold.key}: ${summary}`,
      data: {
        hold: hold.key,
        result: report.result,
        ...(report.tests ? { tests: report.tests } : {}),
        failures: failures.slice(0, 100),
        by: by.actor,
        ...(gate ? { commands: gate.commands, held_at: gate.held_at } : {}),
      } as unknown as JsonObject,
    });
    const act = (task: Task, action: 'done' | 'cancel' | 'reject', text: string) => {
      try {
        // As the system: the reporter (a test run) holds neither the hold task nor every review task of the run.
        this.opts.tasks.act?.(task, action, SYSTEM, `${text}\n\n(reported by ${by.actor})`);
      } catch (err) {
        this.opts.log?.(`pre-merge gate: could not ${action} ${task.key}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    const heldRepos = repos.repos
      .list(run.project_id)
      .filter((r) => run.branches?.[r.name] && (run.commits ?? []).some((c) => c.repo === r.name))
      .map((r) => r.name);
    if (report.result === 'passed') {
      // Queued (and marked on the run, VM-2012) before the hold task is completed: a restart in between merges it.
      const next = this.queueMerge(run, { repos: heldRepos, allow: [], approved: true });
      act(hold, 'done', `The ${summary}${report.note ? `\n\n${report.note}` : ''}`);
      return { merges: await next, rejected: [] };
    }
    const failLine = (f: (typeof failures)[number]) => `- ${f.test}${f.message ? `: ${f.message.split('\n')[0]}` : ''}`;
    const branches = heldRepos.map((r) => `\`${run.branches![r]}\` (${r})`).join(', ');
    act(hold, 'cancel', `The ${summary}: nothing merged.`);
    const rejected: string[] = [];
    for (const t of this.ownTasks(run)) {
      if (t.status !== 'review' && t.status !== 'verified') continue;
      // Its work is on the merge branch already (merged on review, VM-1603): only the held commits failed (VM-2000).
      if (mergedOnReview(run, t)) continue;
      const own = failures.filter((f) => f.task === t.key);
      const rest = failures.filter((f) => f.task !== t.key);
      const text =
        `The ${summary}, so the held work of run ${run.id} was not merged. It is still on ${branches || 'the run branch'}: ` +
        'fetch and merge it to continue from it, fix what the gate found and review again.' +
        (own.length ? `\n\nFailures of this task:\n${own.map(failLine).join('\n')}` : '') +
        (rest.length
          ? `\n\n${own.length ? 'Other failures' : 'Failures'}:\n${rest.slice(0, 30).map(failLine).join('\n')}`
          : '') +
        (report.note ? `\n\n${report.note}` : '');
      act(t, 'reject', text);
      rejected.push(t.key);
    }
    return { merges: [], rejected };
  }

  /**
   * The owner's answer on a held merge (task VM-856; the inbox lets only the owner answer this gate): **Merge**
   * completes the hold task and merges the held repos (queued; the secret scan still runs), **Decline** cancels it
   * and sends the run's review tasks back with the note. Anything else (another gate, no run in the title) is ignored.
   */
  async afterHoldAnswer(item: Partial<InboxItem>): Promise<RepoMerge[]> {
    if (item.type !== 'approval' || item.gate !== MERGE_HOLD_GATE) return [];
    const option = item.answer?.option;
    if (item.answer?.by !== 'owner' || !option) return [];
    const runId = HOLD_TITLE.exec(item.title ?? '')?.[1];
    const run = runId ? (this.opts.repos.runs.get(runId) as Run | undefined) : undefined;
    if (!run) {
      this.opts.log?.('held merge answer without a run', { title: item.title ?? '' });
      return [];
    }
    const context = item.context ?? '';
    // The first marker lines only: they come before any text an agent wrote.
    const heldRepos = (HELD_REPOS.exec(context)?.[1] ?? '').split(', ').filter(Boolean);
    const holdKey = HOLD_TASK_KEY.exec(context)?.[1];
    const hold = holdKey ? this.opts.repos.tasks.getByKey(holdKey) : undefined;
    const note = item.answer?.text?.trim();
    const owner = { kind: 'owner' as const, actor: 'owner' };
    const act = (task: Task, action: 'done' | 'cancel' | 'reject', text: string) => {
      try {
        this.opts.tasks.act?.(task, action, owner, text);
      } catch (err) {
        this.opts.log?.(`held merge: could not ${action} ${task.key}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };
    // A pending pre-merge gate the owner's card settles instead (VM-1700): recorded on the tasks and in the run log.
    if (hold && gateHoldRun(hold) === run.id && (option === MERGE_HOLD_DECLINE || option === MERGE_HOLD_APPROVE)) {
      const at = new Date(this.opts.now?.() ?? Date.now()).toISOString();
      const state = option === MERGE_HOLD_APPROVE ? 'approved' : 'declined';
      const gate = this.markGate(run, hold, { state, settled_at: at, by: 'owner' });
      if (gate) {
        this.opts.runLog?.record(run.id, {
          step: 'merge',
          state: 'warn',
          detail: `${preGateLine(gate)}; hold ${hold.key}`,
        });
      }
    }
    if (option === MERGE_HOLD_DECLINE) {
      const why = `The owner declined the merge of run ${run.id}${note ? `: ${note}` : '.'}`;
      if (hold && hold.status !== 'done' && hold.status !== 'cancelled') act(hold, 'cancel', why);
      for (const t of this.ownTasks(run)) {
        // A task merged on review keeps its place: its work is on the merge branch (VM-2000).
        if ((t.status === 'review' || t.status === 'verified') && !mergedOnReview(run, t)) act(t, 'reject', why);
      }
      return [];
    }
    if (option !== MERGE_HOLD_APPROVE || !heldRepos.length) return [];
    // Queued (and marked on the run, VM-2012) before the hold task is completed: a restart in between merges it.
    const next = this.queueMerge(run, { repos: heldRepos, allow: [], approved: true });
    if (hold && hold.status !== 'done' && hold.status !== 'cancelled') {
      act(hold, 'done', `The owner reviewed run ${run.id} and approved the merge${note ? `: ${note}` : '.'}`);
    }
    return next;
  }

  /**
   * `run.integrated` (VM-27): once per run or terminal after its merges, when at least one repo got new commits into
   * its merge branch — the trigger for "deploy after merges" (one event however many repos were merged).
   */
  private publishIntegrated(run: Run, ended: readonly RepoMerge[], onReview: readonly RepoMerge[] = []): void {
    // Repos the run's reviews merged already (VM-1603) landed too: "deploy after merges" still fires once per run.
    const merges = [
      ...ended.map((e) => (landedHere(e) ? e : (onReview.find((o) => o.repo === e.repo) ?? e))),
      ...onReview.filter((o) => !ended.some((e) => e.repo === o.repo)),
    ];
    const landed = merges.filter(landedHere);
    if (!landed.length) return;
    const terminal = this.terminals.has(run.id);
    this.opts.events?.publish({
      type: 'run.integrated',
      actor: 'system',
      project_id: run.project_id,
      ...(terminal ? {} : { run_id: run.id }),
      summary: `${terminal ? 'terminal' : `${run.mode} run`} merged: ${landed.map((m) => `${m.repo} → ${m.base}`).join(', ')}`,
      data: {
        mode: terminal ? 'terminal' : run.mode,
        repos: merges.map((m) => ({
          repo: m.repo,
          base: m.base,
          status: m.result.status,
          branch: m.branch,
          ...('sha' in m.result && m.result.sha ? { sha: m.result.sha } : {}),
        })),
        ...(terminal ? { terminal_id: run.id } : {}),
      } as unknown as JsonObject,
    });
  }

  /** The latest actual move per repo, even if a later review reported up_to_date or replaced a task record. */
  private mergedOnReview(run: Run): RepoMerge[] {
    if (this.terminals.has(run.id)) return [];
    const newest = new Map<string, RepoMerge>();
    const events =
      this.opts.repos.events?.list({ type: 'task.merged', project_id: run.project_id, run_id: run.id, order: 'asc' }) ??
      [];
    for (const event of events) {
      for (const move of reviewMoves(event.data)) {
        newest.set(move.repo, {
          repo: move.repo,
          base: move.base,
          branch: run.branches?.[move.repo] ?? run.pushed?.[move.repo]?.branch ?? '',
          result: { status: move.status, sha: move.sha },
        });
      }
    }
    return [...newest.values()];
  }

  /**
   * The per-task merge of one review (task VM-1603): per named repo the secret scan, then `sha` into `merge_to`
   * (fast-forward, else a merge commit; the run branch stays). A conflict changes nothing and files no merge task: the
   * run resolves it and reviews again. Untrusted runs, `pull_request` repos and repos VibeMachine cannot merge itself
   * are not merged now; their work merges when the run ends, as before.
   */
  private async integrate(
    run: Run,
    task: Task,
    items: readonly IntegrateItem[],
    asked: number,
  ): Promise<TaskIntegration[]> {
    const { repos } = this.opts;
    const fresh = (repos.runs.get(run.id) as Run | undefined) ?? run;
    const projectRepos = repos.repos.list(run.project_id);
    const sources = untrustedSources(repos, fresh);
    const out: TaskIntegration[] = [];
    const landed: (TaskMerge & { repo: string; status: string; merge_sha: string | null })[] = [];
    let merged: Record<string, TaskMerge> = { ...(repos.tasks.get(task.id)?.merged ?? {}) };
    const log = (repo: string, branch: string, state: 'ok' | 'warn' | 'failed', what: string) =>
      this.opts.runLog?.record(run.id, { step: 'merge', state, detail: `${task.key}: ${branch} (${repo}) ${what}` });
    for (const item of items) {
      const repo = projectRepos.find((r) => r.name === item.repo);
      if (!repo) {
        out.push({ repo: item.repo, status: 'error', message: `the project has no repo ${item.repo}` });
        continue;
      }
      const git = this.gitOf(repo);
      const mergeBranch = git.capabilities.merge ? git.mergeBranch?.bind(git) : undefined;
      // `branches` comes from the node (run end, older nodes); a plain `git push` of the run branch through the
      // master's git proxy (or `vibem run push`) records the pushed tip (VM-1715): either names the branch to merge.
      const branch = fresh.branches?.[repo.name] ?? fresh.pushed?.[repo.name]?.branch;
      const later = `its work merges when the run ends`;
      if (repo.readonly || repo.role === 'reference') {
        out.push({ repo: repo.name, status: 'skipped', message: `repo ${repo.name} is read-only for runs` });
        continue;
      }
      if (!branch) {
        out.push({
          repo: repo.name,
          status: 'error',
          message:
            `VibeMachine has seen no push of the run branch to repo ${repo.name} yet: run \`vibem run push\` ` +
            '(it pushes the run branch from the node and records it), then review again',
        });
        continue;
      }
      if (repo.integration === 'pull_request') {
        out.push({
          repo: repo.name,
          status: 'skipped',
          message: `repo ${repo.name} integrates through one pull request per run: it opens when the run ends`,
        });
        continue;
      }
      if (sources.length) {
        out.push({
          repo: repo.name,
          status: 'held',
          message: `held for the owner: the run worked on untrusted input (${sources[0]}); ${later} after the owner's approval`,
        });
        continue;
      }
      const prev = merged[repo.name];
      if (prev?.sha === item.sha) {
        out.push({ repo: repo.name, status: 'up_to_date', sha: item.sha });
        continue;
      }
      const generic = Boolean(repo.credential) || isSshRemote(repo.remote);
      const remote = generic || !repo.provider_access ? null : remoteName(repo);
      // A branch-head-only host could advance between a check and the merge. Leave it to run end (VM-1995).
      if (!generic && mergeBranch && remote && !git.capabilities.mergeCommit) {
        out.push({
          repo: repo.name,
          status: 'skipped',
          message: `the Git provider cannot merge a specific commit; ${later}`,
        });
        continue;
      }
      if (generic ? !this.opts.nodeMerge : !remote || !mergeBranch) {
        out.push({
          repo: repo.name,
          status: 'skipped',
          message: `VibeMachine cannot merge repo ${repo.name} now; ${later}`,
        });
        continue;
      }
      // Its git server does not answer (VM-3135): nothing to scan or merge now, and no card about it.
      const notNow = (down: string) => {
        log(repo.name, branch, 'warn', `not merged on review: ${down}; ${later}`);
        out.push({ repo: repo.name, status: 'skipped', message: `${down}; ${later} and the server is back` });
      };
      const down = await this.down(repo);
      if (down) {
        notNow(down);
        continue;
      }
      const verdict = this.opts.secretScan
        ? await this.opts.secretScan(fresh, repo, branch, []).catch(scanFailed)
        : null;
      if (verdict && !verdict.merge) {
        log(repo.name, branch, 'failed', `not merged: ${verdict.message}`);
        out.push({ repo: repo.name, status: 'blocked', message: verdict.message });
        continue;
      }
      if (verdict?.note) log(repo.name, branch, verdict.scanned === false ? 'warn' : 'ok', verdict.note);
      const listed = (await this.opts.changedPaths?.(repo, branch, item.sha).catch(() => null)) ?? null;
      const paths = listed ?? [];
      // The pre-merge gate (VM-1702): a change to a shared area is not merged on review; the run-end merge holds it.
      const gateCfg = this.preGateOf(run.project_id);
      const gate = gateCfg ? preGateDecision(gateCfg, { paths, tasks: 1 }).reasons : [];
      if (gate.length) {
        log(repo.name, branch, 'warn', `not merged on review: the pre-merge gate applies (${gate.join('; ')})`);
        out.push({
          repo: repo.name,
          status: 'held',
          message: `held for the pre-merge gate (${gate.join('; ')}); its work merges after the gate, when the run ends`,
        });
        continue;
      }
      let result: MergeBranchResult | { status: 'error'; message: string };
      try {
        const identity = this.opts.identity?.(run.project_id);
        const input = {
          head: branch,
          base: repo.merge_to,
          title: `Merge ${task.key} (${branch}) into ${repo.merge_to}`,
          // The run goes on on its branch (VM-1603): the run-end merge deletes it.
          deleteHead: false,
          sha: item.sha,
          ...(identity ? { identity } : {}),
        };
        result = generic
          ? await this.opts.nodeMerge!(fresh, repo, input)
          : await mergeBranch!({ repo: remote!, ...input });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const cut = mergeRefusedByRemote(message) ? null : await this.down(repo);
        if (cut) {
          notNow(cut);
          continue;
        }
        result = { status: 'error', message };
      }
      if (result.status === 'conflict') {
        log(
          repo.name,
          branch,
          'warn',
          `conflicts with ${repo.merge_to} (${result.files.length} files): the run resolves it`,
        );
        out.push({ repo: repo.name, status: 'conflict', files: result.files });
        // Counted by the cycle stats (VM-1605): per-task conflicts the run resolves itself, never a merge task.
        this.opts.events?.publish({
          type: 'task.merge_conflict',
          actor: `run:${run.id}`,
          project_id: run.project_id,
          run_id: run.id,
          task_id: task.id,
          summary: `${task.key}: ${branch} (${repo.name}) conflicts with ${repo.merge_to}; the run resolves it`,
          data: {
            task_id: task.id,
            key: task.key,
            run_id: run.id,
            repo: repo.name,
            base: repo.merge_to,
            files: result.files.slice(0, 200),
          },
        });
        continue;
      }
      // The server's rules forbid the merge (VM-2250): nothing for the run to resolve; the run-end merge files the
      // blocked merge task and the owner's item.
      if (result.status === 'missing' || result.status === 'error' || result.status === 'refused') {
        log(repo.name, branch, 'failed', `could not be merged into ${repo.merge_to}: ${result.message}`);
        out.push({ repo: repo.name, status: 'error', message: `${result.message}; ${later}` });
        continue;
      }
      const at = new Date(this.opts.now?.() ?? Date.now()).toISOString();
      const record: TaskMerge = { sha: item.sha, at, run_id: run.id, base: repo.merge_to, paths: paths.slice(0, 500) };
      merged = { ...merged, [repo.name]: record };
      recordDocChange(repos, run.id, { at, changed: { [repo.name]: listed } });
      landed.push({
        ...record,
        repo: repo.name,
        status: result.status,
        merge_sha: result.status === 'up_to_date' ? null : result.sha,
      });
      const sha = result.status === 'up_to_date' ? item.sha : (result.sha ?? item.sha);
      log(
        repo.name,
        branch,
        'ok',
        result.status === 'up_to_date'
          ? `already in ${repo.merge_to}`
          : `merged into ${repo.merge_to}${result.status === 'fast_forward' ? ' (fast-forward)' : ''}`,
      );
      out.push({ repo: repo.name, status: result.status, sha });
    }
    if (landed.length) {
      const current = repos.tasks.get(task.id);
      repos.tasks.update(task.id, { merged: { ...(current?.merged ?? {}), ...merged } });
      this.opts.events?.publish({
        type: 'task.merged',
        actor: `run:${run.id}`,
        project_id: run.project_id,
        run_id: run.id,
        task_id: task.id,
        summary: `${task.key} merged: ${landed.map((m) => `${m.repo} → ${m.base}`).join(', ')}`,
        data: {
          task_id: task.id,
          key: task.key,
          run_id: run.id,
          repos: landed.map((m) => ({
            repo: m.repo,
            base: m.base,
            status: m.status,
            sha: m.sha,
            merge_sha: m.merge_sha,
            paths: m.paths,
          })),
          waited_ms: Math.max(0, (this.opts.now?.() ?? Date.now()) - asked),
        },
      });
    }
    return out;
  }

  /**
   * The remote refused to take a run's merge into `merge_to` (VM-2183): a protected branch, a ruleset, a credential
   * that may push branches but not `merge_to`. The run's tasks in review must not be verified (their work is not on
   * `merge_to`): they wait for a blocked merge task of the branch (status `backlog`, so no run starts it before the
   * owner fixed the cause and made it ready), get a "merge blocked" note, and one inbox item per repo names `merge_to`,
   * the remote's message and the fixes. Returns the merge task's key.
   */
  private mergeRefused(run: Run, repo: Repo, branch: string, message: string, keys: (string | undefined)[]): string {
    const { repos } = this.opts;
    const title = mergeTaskTitle(branch, repo.merge_to, repo.name);
    const said = clip(message.trim(), 1500);
    const fixes =
      `- allow the VibeMachine user (the repo's credential) to push to \`${repo.merge_to}\` (branch protection, ` +
      'rulesets, protected branches on the provider), or\n' +
      `- switch the repo to pull-request mode (Repos page: integration \`pull_request\`): runs then open a pull ` +
      `request into \`${repo.merge_to}\` instead of merging, or\n` +
      `- give the repo another merge_to that VibeMachine may push to (Repos page, or \`vibem repo set ${repo.name} --project ${repos.projects.get(run.project_id)?.slug ?? run.project_id} ` +
      '--merge-to <branch>`).';
    const open = repos.tasks
      .list(run.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] })
      .find((t) => t.type === 'merge' && t.title === title);
    const task =
      open ??
      this.opts.tasks.create(
        run.project_id,
        {
          title,
          type: 'merge',
          priority: 0,
          status: 'backlog',
          description:
            `Run ${run.id} (${run.mode}${keys.length ? `, ${keys.join(', ')}` : ''}) pushed \`${branch}\` to repo ` +
            `\`${repo.name}\`, but the remote refused its merge into \`${repo.merge_to}\`; \`${repo.merge_to}\` is ` +
            `unchanged.\n\nThe remote said:\n\n${said}\n\nFix the cause first:\n${fixes}\n\nThen make this task ` +
            `ready: a merge run merges \`${branch}\` into \`${repo.merge_to}\` (or merge it by hand and mark this ` +
            'task done). The tasks of the run wait for it in review.',
          acceptance: [`\`${branch}\` is merged into \`${repo.merge_to}\` of repo \`${repo.name}\``],
          labels: ['merge', 'merge-blocked'],
          allow_duplicate: true,
        },
        { kind: 'controller', actor: 'system' },
      );
    this.waitForMerge(run, task, repo.name);
    const note =
      `merge blocked: ${repo.name} — the remote refused the merge of \`${branch}\` into \`${repo.merge_to}\` ` +
      `(${clip(said.replace(/\s+/g, ' '), 300)}). This task's work is not on \`${repo.merge_to}\`; it waits in ` +
      `review for merge task ${task.key}.`;
    for (const t of this.ownTasks(run)) {
      if (t.status !== 'review' || t.id === task.id || t.merged?.[repo.name]?.run_id === run.id) continue;
      if (t.handoff?.includes(`merge task ${task.key}.`)) continue;
      repos.tasks.update(t.id, { handoff: [note, t.handoff ?? ''].filter(Boolean).join('\n\n').slice(0, 65_536) });
    }
    if (repos.inbox) {
      try {
        const project = repos.projects.get(run.project_id);
        const { item, created } = new HealthItems({
          repos: { inbox: repos.inbox },
          ...(this.opts.events ? { events: this.opts.events } : {}),
          ...(this.opts.now ? { now: this.opts.now } : {}),
        }).raise({
          key: `merge-refused:${run.project_id}:${repo.name}`,
          project_id: run.project_id,
          run_id: run.id,
          urgency: 'urgent',
          title: `${project?.name ?? 'Project'}: the remote refuses merges into ${repo.merge_to} of ${repo.name}`,
          context:
            `VibeMachine could not merge run ${run.id}'s branch \`${branch}\` into \`${repo.merge_to}\` of repo ` +
            `\`${repo.name}\`: the remote refused it.\n\nThe remote said:\n\n${said}\n\nNothing of it is on ` +
            `\`${repo.merge_to}\`. Its tasks wait in review for merge task ${task.key} (no test run verifies them ` +
            `before).\n\nFix one of:\n${fixes}\n\nThen make ${task.key} ready (a merge run merges the branch), or ` +
            'merge it by hand and mark it done.',
        });
        if (created && run.task_ids.length) repos.inbox.update(item.id, { task_ids: [task.id, ...run.task_ids] });
      } catch (err) {
        this.opts.log?.('the refused merge item could not be raised', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return task.key;
  }

  /** The merge task for a conflicting branch (one per branch while open) and the project's merge rules. */
  private conflictTask(run: Run, repo: Repo, branch: string, files: string[], keys: (string | undefined)[]): string {
    const { repos } = this.opts;
    const title = mergeTaskTitle(branch, repo.merge_to, repo.name);
    const open = repos.tasks
      .list(run.project_id, { status: ['backlog', 'ready', 'in_progress', 'review', 'blocked'] })
      .find((t) => t.type === 'merge' && t.title === title);
    if (open) {
      this.waitForMerge(run, open, repo.name);
      return open.key;
    }
    this.ensureRules(run.project_id);
    const task = this.opts.tasks.create(
      run.project_id,
      {
        title,
        type: 'merge',
        priority: 0,
        description:
          (this.terminals.has(run.id)
            ? `Workspace terminal ${run.id} pushed \`${branch}\` to repo `
            : `Run ${run.id} (${run.mode}${keys.length ? `, ${keys.join(', ')}` : ''}) pushed \`${branch}\` to repo `) +
          `\`${repo.name}\`, which does not merge cleanly into \`${repo.merge_to}\`; \`${repo.merge_to}\` is unchanged.\n\n` +
          this.mergedNote(run, repo.name) +
          `Files the branch changes (the conflicts are among them):\n` +
          files
            .slice(0, 50)
            .map((f) => `- ${f}`)
            .join('\n') +
          (files.length > 50 ? `\n- … ${files.length - 50} more` : '') +
          `\n\nThe branch is already in your session repo as \`origin/${branch}\` (\`git fetch origin ${branch}\` ` +
          `refreshes it). In your run branch: \`git merge origin/${branch}\`, resolve the conflicts following the ` +
          `project's merge rules, run the tests and commit; VibeMachine merges your branch into ` +
          `\`${repo.merge_to}\` after the run and then deletes \`${branch}\`.`,
        acceptance: [
          `\`${branch}\` is merged into the run branch with every conflict resolved`,
          'the tests covering the conflicting files pass',
        ],
        labels: ['merge'],
      },
      { kind: 'controller', actor: 'system' },
    );
    this.waitForMerge(run, task, repo.name);
    return task.key;
  }

  /**
   * Which of the run's tasks merged into `repo` on review already (VM-1605): the merge task carries only the commits
   * after them (the leftovers); empty when none did.
   */
  private mergedNote(run: Run, repo: string): string {
    if (this.terminals.has(run.id)) return '';
    const keys = run.task_ids
      .map((id) => this.opts.repos.tasks.get(id))
      .filter((t) => t?.merged?.[repo]?.run_id === run.id)
      .map((t) => t!.key);
    return keys.length
      ? `${keys.join(', ')} merged into it on review already: only the commits after them are left to merge.\n\n`
      : '';
  }

  /**
   * The tasks whose work the run still answers for: not one rejected while it went on, nor one a later run reworked and
   * merged since (VM-2303). What happens to the run's branch says nothing about those.
   */
  private ownTasks(run: Run): Task[] {
    if (!run.task_ids.length) return []; // a terminal's stand-in run has no tasks (and no stamps)
    return claimIds(run)
      .map((id) => this.opts.repos.tasks.get(id))
      .filter((t): t is Task => !!t && !superseded(run, t));
  }

  /**
   * The run's tasks in `review` wait for the merge task of its conflicting branch (VM-529): their work is not on
   * `merge_to` until it is merged, so a test run must not verify them before (a dependency in review/done unblocks).
   */
  private waitForMerge(run: Run, merge: Task, repo?: string): void {
    if (this.terminals.has(run.id)) return;
    const { repos } = this.opts;
    for (const t of this.ownTasks(run)) {
      if (t.id === merge.id || t.status !== 'review' || t.depends_on.includes(merge.id)) continue;
      // Its work in this repo is on the merge branch already (merged on review, VM-1603): nothing to wait for.
      // A hold (no repo) holds only the commits after the per-task merges (VM-2000).
      if (repo ? t.merged?.[repo]?.run_id === run.id : mergedOnReview(run, t)) continue;
      repos.tasks.update(t.id, { depends_on: [...t.depends_on, merge.id] });
    }
  }

  /**
   * After `merge_to` of a repo moved, deletes the conflicting branches of the project's recent merge tasks for that
   * repo that it now contains (the provider keeps a branch with commits of its own). Never fails the merge. `git` is
   * the provider the merge used: the project's own integration when it has one (VM-2001), not the master's default.
   */
  private async cleanupConflictBranches(
    run: Run,
    repo: Repo,
    remote: string,
    merged: string,
    git: Pick<GitProvider, 'deleteMergedBranch'>,
  ): Promise<void> {
    const { repos } = this.opts;
    if (!git.deleteMergedBranch) return;
    const since = Date.now() - CLEANUP_WINDOW_MS;
    const branches = new Map<string, Task[]>();
    for (const t of repos.tasks.list(run.project_id, { type: 'merge' })) {
      if (t.status === 'cancelled' || Date.parse(t.updated_at) < since) continue;
      const m = MERGE_TASK_TITLE.exec(t.title);
      if (m && m[2] === repo.merge_to && m[3] === repo.name && m[1] !== merged) {
        branches.set(m[1]!, [...(branches.get(m[1]!) ?? []), t]);
      }
    }
    for (const [branch, tasks] of branches) {
      try {
        const r = await git.deleteMergedBranch({ repo: remote, branch, base: repo.merge_to });
        if (r !== 'deleted') continue;
        this.settleMergeTasks(run, tasks, branch, repo.merge_to);
        this.opts.events?.publish({
          type: 'run.merged',
          actor: 'system',
          project_id: run.project_id,
          run_id: run.id,
          summary: `${branch} (${repo.name}) is in ${repo.merge_to}: branch deleted`,
          data: { repo: repo.name, branch, base: repo.merge_to, result: { status: 'branch_deleted' } },
        });
      } catch (err) {
        this.opts.log?.('merge branch cleanup failed', {
          run_id: run.id,
          branch,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * A merge task whose branch `merge_to` now contains (task VM-195) has nothing left to merge: when it is still `ready`
   * (the merge run never started it, or it was released when the run ended before this merge) or `in_progress` held
   * by no active run, it goes to `review` for the test run — never to another merge run.
   */
  private settleMergeTasks(run: Run, tasks: readonly Task[], branch: string, base: string): void {
    const act = this.opts.tasks.act?.bind(this.opts.tasks);
    if (!act) return;
    const { repos } = this.opts;
    const held = new Set(
      ACTIVE_RUN_STATUSES.flatMap((status) => repos.runs.list({ project_id: run.project_id, status })).flatMap(
        (r) => r.task_ids,
      ),
    );
    const note = `\`${branch}\` is in \`${base}\` (merged by run ${run.id}); nothing left to merge.`;
    for (const stale of tasks) {
      const t = repos.tasks.get(stale.id) ?? stale;
      if (t.status !== 'ready' && !(t.status === 'in_progress' && !held.has(t.id))) continue;
      try {
        const started = t.status === 'ready' ? act(t, 'start', SYSTEM, note) : t;
        act(started, 'review', SYSTEM, note);
      } catch (err) {
        this.opts.log?.('settling a merged merge task failed', {
          run_id: run.id,
          task: t.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Opens (or refreshes) the pull request of a run branch (task VM-21): body with the run's summary, its tasks with
   * their handoffs (how it was verified, test results) and links to its artifacts; the link is recorded for the sync
   * (comments → task notes, merged → tasks done). An open pull request of the same tasks in this repo from an earlier
   * run is superseded (closed with a comment). The run's finished tasks wait for the pull request.
   */
  private async openPullRequest(
    git: Pick<GitProvider, 'openPullRequest' | 'commentIssue'> & Partial<Pick<GitProvider, 'getRepo' | 'resolveRepo'>>,
    run: Run,
    repo: Repo,
    remote: string,
    branch: string,
  ): Promise<RepoMerge> {
    const { repos } = this.opts;
    const tasks = run.task_ids.map((id) => repos.tasks.get(id)).filter((t): t is Task => Boolean(t));
    const keys = tasks.map((t) => t.key);
    const title = tasks.length
      ? tasks.length === 1
        ? `${tasks[0]!.key}: ${tasks[0]!.title}`
        : `${keys.join(', ')}: ${tasks[0]!.title} (+${tasks.length - 1})`
      : `${run.mode} run ${run.id}`;
    const base: Pick<RepoMerge, 'repo' | 'branch' | 'base'> = { repo: repo.name, branch, base: repo.merge_to };
    let pr: PullRequestInfo;
    try {
      pr = await git.openPullRequest!({
        repo: remote,
        head: branch,
        base: repo.merge_to,
        title: title.slice(0, 250),
        body: this.pullRequestBody(run, repo, tasks),
      });
    } catch (err) {
      return { ...base, result: { status: 'error', message: err instanceof Error ? err.message : String(err) } };
    }
    const links = repos.gitLinks;
    let linkId = '';
    if (links) {
      const known = await this.dropForeignLinks(git, repo, remote);
      const existing = links.find(repo.id, 'pull_request', pr.number);
      const link = existing
        ? // Open now, also when the link was closed meanwhile (VM-2317).
          (links.update(existing.id, {
            url: pr.url,
            title: pr.title,
            state: pr.state,
            run_id: run.id,
            task_ids: run.task_ids,
          }) ?? existing)
        : links.create({
            project_id: run.project_id,
            repo_id: repo.id,
            kind: 'pull_request',
            number: pr.number,
            url: pr.url,
            title: pr.title,
            run_id: run.id,
            task_ids: run.task_ids,
            head: branch,
            base: repo.merge_to,
          });
      linkId = link.id;
      if (known) await this.supersede(git, repo, remote, link.id, pr, run.task_ids);
    }
    for (const t of tasks) {
      try {
        const fresh = repos.tasks.get(t.id) ?? t;
        this.opts.tasks.waitPullRequest?.(fresh, pr.url, SYSTEM);
      } catch (err) {
        this.opts.log?.('task wait for pull request failed', {
          run_id: run.id,
          task: t.key,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ...base, result: { status: 'pr_opened', number: pr.number, url: pr.url, link: linkId } };
  }

  /**
   * Pull request links of another repository the repo pointed at before (VM-2312) go before a number is looked up: a new
   * pull request would take over such a link, and superseding one would close somebody else's. False = the provider could
   * not say, nothing is closed.
   */
  private async dropForeignLinks(
    git: Partial<Pick<GitProvider, 'getRepo' | 'resolveRepo'>>,
    repo: Repo,
    remote: string,
  ): Promise<boolean> {
    const { gitLinks } = this.opts.repos;
    if (!gitLinks || !('getRepo' in git)) return true;
    try {
      const links = gitLinks.list({ repo_id: repo.id, kind: 'pull_request' });
      const foreign = await foreignLinks(git as Pick<GitProvider, 'getRepo' | 'resolveRepo'>, remote, links);
      const drop = () => dropLinks(this.opts, repo, foreign);
      if (foreign.length && this.opts.events) this.opts.events.atomic(drop);
      else drop();
      return true;
    } catch (err) {
      this.opts.log?.('checking the pull request links of a repo failed', {
        repo: repo.name,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** Closes the open pull requests of the same tasks in this repo from earlier runs (a newer run reworked them). */
  private async supersede(
    git: Pick<GitProvider, 'commentIssue'>,
    repo: Repo,
    remote: string,
    keep: string,
    pr: PullRequestInfo,
    taskIds: readonly string[],
  ): Promise<void> {
    const links = this.opts.repos.gitLinks;
    if (!links || !taskIds.length) return;
    for (const old of links.list({ repo_id: repo.id, kind: 'pull_request', state: ['open'] })) {
      if (old.id === keep || !old.task_ids.some((id) => taskIds.includes(id))) continue;
      try {
        await git.commentIssue?.(remote, old.number, `${VIBEM_MARK}Superseded by #${pr.number} (${pr.url}).`, {
          close: true,
        });
        links.update(old.id, { state: 'closed' });
      } catch (err) {
        this.opts.log?.('closing a superseded pull request failed', {
          repo: repo.name,
          number: old.number,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private pullRequestBody(run: Run, repo: Repo, tasks: readonly Task[]): string {
    const { repos } = this.opts;
    const ui = this.opts.uiUrl?.()?.replace(/\/+$/, '') ?? null;
    const project = repos.projects.get(run.project_id);
    const parts: string[] = [];
    const runRef = ui && project ? `[${run.id}](${ui}/projects/${project.slug}/runs/${run.id})` : run.id;
    parts.push(`Opened by VibeMachine for ${run.mode} run ${runRef} (repo \`${repo.name}\`).`);
    const summary = runSummaryText(repos, run);
    if (summary?.trim()) parts.push(`## Summary\n${clip(summary.trim(), 6000)}`);
    if (tasks.length) {
      parts.push(
        '## Tasks\n' +
          tasks
            .map((t) => {
              const head = `### ${t.key} — ${t.title}`;
              const acc = t.acceptance.length
                ? `\n**Acceptance**\n${t.acceptance.map((a) => `- ${a}`).join('\n')}`
                : '';
              const hand = t.handoff?.trim()
                ? `\n**Handoff (verification, test results)**\n${clip(t.handoff.trim(), 4000)}`
                : '';
              return head + acc + hand;
            })
            .join('\n\n'),
      );
    }
    const artifacts = (repos.artifacts?.list({ run_id: run.id }) ?? []).slice(0, 30);
    if (artifacts.length) {
      parts.push(
        '## Artifacts\n' +
          artifacts
            .map((a) => `- ${ui ? `[${a.name}](${ui}/api/v1/artifacts/${a.id}/content)` : a.name} (${a.kind})`)
            .join('\n'),
      );
    }
    parts.push(
      '---\nReview comments come back to the tasks as notes; merging this pull request completes them. ' +
        'Request changes to send the tasks back to a dev run.',
    );
    return clip(parts.join('\n\n'), 60_000);
  }

  /** Seeds the agent-editable `merge-rules` prompt of a project on its first conflict. */
  private ensureRules(projectId: string): void {
    const prompts = this.opts.prompts;
    if (!prompts || prompts.list(projectId).some((p) => p.name === MERGE_RULES_PROMPT)) return;
    prompts.put(
      projectId,
      MERGE_RULES_PROMPT,
      { body: MERGE_RULES_DEFAULT, agent_editable: true },
      { kind: 'controller', actor: 'system' },
    );
  }

  private publish(run: Run, m: RepoMerge): void {
    const r = m.result;
    if (r.status === 'held') {
      const what = r.gate?.length
        ? `held for the pre-merge gate (${r.gate.join('; ')}): task ${m.task ?? ''}`
        : `held for the owner's review (untrusted input): task ${m.task ?? ''}`;
      if (!this.terminals.has(run.id)) {
        this.opts.runLog?.record(run.id, { step: 'merge', state: 'warn', detail: `${m.branch} (${m.repo}) ${what}` });
      }
      this.opts.events?.publish({
        type: 'run.merge_held',
        actor: 'system',
        project_id: run.project_id,
        run_id: run.id,
        summary: `${m.branch} (${m.repo}) ${what}`,
        data: m as unknown as JsonObject,
      });
      return;
    }
    const cleanup = 'cleanup' in r && r.cleanup ? clip(r.cleanup, 500) : undefined;
    const outcome =
      r.status === 'pr_opened'
        ? `pull request #${r.number} opened into ${m.base}: ${r.url}`
        : r.status === 'fast_forward' || r.status === 'merged'
          ? `merged into ${m.base}${r.status === 'fast_forward' ? ' (fast-forward)' : ''}`
          : r.status === 'up_to_date'
            ? `already in ${m.base}`
            : r.status === 'conflict'
              ? `conflicts with ${m.base}: merge task ${m.task}`
              : `could not be merged into ${m.base}: ${'message' in r ? r.message : r.status}`;
    const what = cleanup ? `${outcome}; the branch could not be deleted: ${cleanup}` : outcome;
    const failed = r.status === 'error' || r.status === 'missing' || r.status === 'blocked';
    if (cleanup) this.opts.log?.('run branch cleanup failed', { run_id: run.id, branch: m.branch, error: cleanup });
    if (r.status === 'error' || r.status === 'missing') this.opts.log?.('run merge failed', { run_id: run.id, ...m });
    if (!this.terminals.has(run.id)) {
      this.opts.runLog?.record(run.id, {
        step: 'merge',
        state: r.status === 'conflict' || cleanup ? 'warn' : failed ? 'failed' : 'ok',
        detail: `${m.branch} (${m.repo}) ${what}${failed && m.task ? `: merge task ${m.task}` : ''}`,
        // Name a merge task only when one exists (VM-2183).
        ...(failed ? { hint: mergeFailedHint(m) } : {}),
        ...(cleanup ? { hint: `The merge is complete. Delete ${m.branch} on the git host by hand.` } : {}),
      });
    }
    this.opts.events?.publish({
      type:
        r.status === 'pr_opened'
          ? 'run.pr_opened'
          : r.status === 'conflict'
            ? 'run.merge_conflict'
            : failed
              ? 'run.merge_failed'
              : 'run.merged',
      actor: 'system',
      project_id: run.project_id,
      ...(this.terminals.has(run.id) ? {} : { run_id: run.id }),
      summary: `${this.terminals.has(run.id) ? 'terminal ' : ''}${m.branch} (${m.repo}) ${what}`,
      data: (this.terminals.has(run.id) ? { ...m, terminal_id: run.id } : m) as unknown as JsonObject,
    });
  }
}

/**
 * Whether a merge error is the remote refusing the push into the merge branch (VM-2183): branch protection (Gitea
 * "Not allowed to push to protected branch", GitHub GH006 / rulesets, GitLab protected branches), a pre-receive hook,
 * or a credential without write access. Not a moved merge branch (non-fast-forward) or a network error.
 */
export function mergeRefusedByRemote(message: string): boolean {
  if (/non-fast-forward|fetch first|timed? ?out|could not resolve host|connection (refused|reset)/i.test(message)) {
    return false;
  }
  return /protected branch|not allowed to (push|merge)|rule(set)?s? violat|repository rule|pre-receive hook declined|remote rejected|forbidden|\b40[13]\b|permission (to \S+ )?denied|access denied|write access|read[- ]only|unauthori[sz]ed|insufficient (scope|permission)/i.test(
    message,
  );
}

/** The run-log hint of a failed merge: the merge task when there is one, else what to do by hand. */
function mergeFailedHint(m: RepoMerge): string {
  if (m.task) return `Look at merge task ${m.task}: it says why and what to fix first.`;
  if (m.result.status === 'blocked')
    return 'The secret scan blocked it: see the inbox item to allow or fix the finding.';
  return `Merge the run branch ${m.branch} into ${m.base} by hand, or fix the cause and start a merge run.`;
}

/** A merge that moved the merge branch. */
function landedHere(m: RepoMerge): boolean {
  return m.result.status === 'fast_forward' || m.result.status === 'merged';
}

function canMerge(git: Pick<GitProvider, 'capabilities' | 'mergeBranch' | 'openPullRequest'>): boolean {
  const { merge, pullRequests } = git.capabilities;
  return Boolean((merge && git.mergeBranch) || (pullRequests && git.openPullRequest));
}

/** Repo name on the git provider: the last path segment of an http(s) remote (as for run credentials). */
function remoteName(repo: Repo): string | null {
  if (!/^https?:\/\//.test(repo.remote)) return null;
  try {
    return (
      new URL(repo.remote).pathname
        .split('/')
        .pop()
        ?.replace(/\.git$/, '') || null
    );
  } catch {
    return null;
  }
}

/** `ssh://…`, `git+ssh://…` or scp-like `user@host:path`. */
function isSshRemote(remote: string): boolean {
  return /^(?:ssh|git\+ssh|ssh\+git):\/\//i.test(remote) || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^:\s]+$/.test(remote);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…`;
}

/**
 * Whether `task`'s work merged into a merge branch on review in `run` (VM-1603): a held run-end merge then holds only
 * the commits after it, so neither a failed gate nor a Decline sends the task back (VM-2000, as VM-1789 for ended runs).
 */
function mergedOnReview(run: Run, task: Task): boolean {
  return Object.values(task.merged ?? {}).some((m) => m?.run_id === run.id);
}
