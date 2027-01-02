import { z } from 'zod';
import {
  NonEmptyString,
  Provider,
  RUN_MODES,
  SCHEDULED_MODES,
  sideModeStartHint,
  WORK_MODES,
  TASK_TYPES,
  Timestamp,
  Ulid,
  WorkMode,
  Version,
} from './common.js';
import { listQuery } from '../api/list.js';
import { EFFORTS } from '../config/enums.js';
import { named } from './registry.js';
import { PauseState } from './pause-point.js';
import { ProjectCycles } from './cycle.js';
import { MessageAttachments } from './attachment.js';
import { GPU_VENDORS, GpuRequest } from './device.js';
import { RunPermissionsStamp } from '../permissions.js';
import { USAGE_GROUPS } from './usage-groups.js';

/** SPEC §4.6 */
export const RunMode = named('RunMode', z.enum(RUN_MODES));
export type RunMode = z.infer<typeof RunMode>;

export const RUN_STATUSES = [
  'queued',
  'starting',
  'running',
  'succeeded',
  'failed',
  'stopped',
  'lost',
  'yielded',
  'limited',
  /** An interactive (controller/chat) session let go after its idle time; resumable with `POST /runs/:id/input`. */
  'idle',
] as const;
export const RunStatus = named('RunStatus', z.enum(RUN_STATUSES));
export type RunStatus = z.infer<typeof RunStatus>;

export const Usage = named(
  'Usage',
  z.object({
    input: z.int().min(0),
    output: z.int().min(0),
    cache_read: z.int().min(0),
    cache_write: z.int().min(0),
    cost_usd: z.number().min(0),
    /** Reasoning tokens (part of `output` for OpenAI models; SPEC §17.8). */
    reasoning: z.int().min(0).optional(),
    /** Model calls (turns). */
    requests: z.int().min(0).optional(),
    /** `cost_usd` was estimated from the price table (the provider reported none). */
    cost_estimated: z.boolean().optional(),
    /**
     * Part of the usage has no known cost (the provider reported none and the model has no price): `cost_usd` covers
     * only the priced part, clients show "n/a" instead of `$0` (task 223).
     */
    cost_unknown: z.boolean().optional(),
    /** Provider limit windows the usage counted against (e.g. `five_hour`). */
    window_ids: z.array(z.string()).optional(),
    /**
     * The provisional part of the totals (task VM-938): per-call usage of a turn that is still running (cost
     * estimated from the price table), already included in the counters above and replaced by the provider's exact
     * figures at the turn's result. Absent when every turn is settled.
     */
    live: z
      .object({
        input: z.int().min(0),
        output: z.int().min(0),
        cache_read: z.int().min(0),
        cache_write: z.int().min(0),
        cost_usd: z.number().min(0),
        requests: z.int().min(0),
      })
      .optional(),
    /**
     * What of the provider conversation `id` is counted above already (VM-2252; providers that report the running
     * total of the conversation, Codex): the next total adds only what it exceeds this by. Without `live`.
     */
    thread: z
      .object({
        id: z.string(),
        input: z.int().min(0),
        output: z.int().min(0),
        cache_read: z.int().min(0),
        cache_write: z.int().min(0),
        reasoning: z.int().min(0),
      })
      .optional(),
  }),
  'Normalised token usage and cost (SPEC §17.8)',
);
export type Usage = z.infer<typeof Usage>;

export const RunCommit = named(
  'RunCommit',
  z.object({
    repo: z.string(),
    sha: z.string(),
    message: z.string().optional(),
  }),
);
export type RunCommit = z.infer<typeof RunCommit>;

/** An MCP server as a run got it: catalog entry revision, pinned package version, tool allowlist (empty = all). */
export const RunMcpStamp = named(
  'RunMcpStamp',
  z.object({
    name: z.string(),
    revision: z.int(),
    version: z.string().nullable(),
    tools: z.array(z.string()),
  }),
);
export type RunMcpStamp = z.infer<typeof RunMcpStamp>;

/**
 * Full version stamping (SPEC §17.7, task 156): everything that shaped a run, for A/B comparison and regression hunts.
 * The master stamps what it decides at creation/dispatch; the node adds the image digest and the provider CLI version
 * when the session starts (`run.status`). `null` = not known (yet).
 */
/** How long a soft stop waits for the run to commit and hand off before the hard stop (VM-1656). */
export const SOFT_STOP_MS = 2 * 60_000;
/** Who asked for a soft stop (VM-1656). */
export type SoftStopKind = 'guard' | 'budget' | 'controller' | 'system' | 'context' | 'finish';
/** How long "Finish and stop" waits for the run to finish its task by default (VM-1713, `modes.<mode>.finish_timeout_minutes`). */
export const FINISH_TIMEOUT_DEFAULT_MINUTES = 30;
/** The end reason of a run that finished its task and ended after "Finish and stop" (VM-1713). */
export const FINISHED_ON_REQUEST_REASON = 'finished on request';

/** Run guards (SPEC §17.19): API calls and the creating guards. */
export const GUARD_KIND_NAMES = [
  'api_calls',
  'tasks_created',
  'inbox_items',
  'prompt_edits',
  'memory_entries',
] as const;

export const RunStamps = named(
  'RunStamps',
  z.object({
    /** Historical task links that no longer give this run a claim (VM-2021). */
    withdrawn_task_ids: z.array(Ulid).optional(),
    /**
     * When a work run's session was last kept on a usage limit (VM-1677, VM-2030): the 36 h end of the kept session is
     * timed from it, across master restarts.
     */
    limit_kept_at: z.string().max(40).optional(),
    /**
     * What the last resume of a kept run changed (VM-2477): the account the session was on and why it was kept. Both
     * come back when the wake-up fails before the agent starts.
     */
    limit_resume: z.object({ account_id: Ulid.nullable(), reason: z.string().max(4000).nullable() }).optional(),
    /** When a wake-up of a kept run last failed before its agent started (VM-2477): tried again 5 min later. */
    wake_failed_at: z.string().max(40).optional(),
    /**
     * A kept run steps aside while the limit policy lets the project use the other provider (VM-2328): it does not
     * count as the project's active run until the provider has a usable account again.
     */
    limit_aside: z.boolean().optional(),
    /** The name of the run's account, removed while the run was active or asleep (VM-2330): it cannot resume on it. */
    account_removed: z.string().max(200).optional(),
    /**
     * When the run first started (VM-2040): `started_at` is the start of the current segment, a session kept on a
     * usage limit and resumed (VM-1677) gets a new one; the direct-mode dev phase is measured from the first start.
     */
    first_started_at: z.string().max(40).optional(),
    /**
     * Run merges queued and not finished yet (VM-2012): written before the merge is queued, removed when it ran; a
     * restarted master queues them again. `repos`/`allow`/`approved`: a held merge the owner approved or a secret-scan
     * allowance (absent = the run-end merge of every repo). A merge whose node was away keeps its rest here
     * (VM-2265), as does one whose git server does not answer (VM-3135): `settled` = the repos merged or failed before,
     * `run_end` = it is the merge at the run's end.
     */
    merge_pending: z
      .array(
        z.object({
          id: z.string().max(64),
          at: z.string().max(64),
          repos: z.array(z.string().max(200)).max(100).optional(),
          allow: z.array(z.string().max(500)).max(1000).optional(),
          approved: z.boolean().optional(),
          settled: z.array(z.string().max(200)).max(100).optional(),
          run_end: z.boolean().optional(),
        }),
      )
      .max(50)
      .optional(),
    /**
     * What the run changed outside the document paths (`task_types.research.write_paths`), one entry per merge on
     * review and one per exit of its session (VM-2736): a task whose runs changed only documents may close without a
     * test run. `unknown`: the changed paths could not be listed. An ended run without a `final` entry is unknown too.
     */
    doc_changes: z
      .array(
        z.object({
          at: z.string().max(64),
          outside: z.array(z.string().max(1200)).max(5),
          unknown: z.boolean().optional(),
          final: z.boolean().optional(),
        }),
      )
      .max(200)
      .optional(),
    /** Repos whose run-end merge reached the merge branch (VM-2736). */
    landed_repos: z.array(z.string().max(200)).max(100).optional(),
    /** VibeMachine version of the master that created the run. */
    vibem_version: z.string().nullable(),
    /** `vibem_version` of the node that ran it. */
    node_version: z.string().nullable(),
    /** Provider CLI version (`tools/<provider>/current` of the node data dir, else the run image's label). */
    cli_version: z.string().nullable(),
    /** Where `cli_version` came from: the node data dir (`tools`) or the run image (`image`). */
    cli_source: z.enum(['tools', 'image']).nullable(),
    /** Run image reference (the digest is `Run.image_digest`). */
    image: z.string().nullable(),
    /** Host runtime only (no image): fingerprint of the host toolchain. */
    host_fingerprint: z.string().nullable(),
    /** sha256 (16 hex) of the assembled prompt text. */
    prompt_hash: z.string().nullable(),
    /** Prompt-builder blocks that made the prompt (`name@version`; the builder comes with task 142). */
    prompt_blocks: z.array(z.string()),
    /** sha256 (16 hex) of the prompt-builder options. */
    options_hash: z.string().nullable(),
    /** Skills (`name@version`). */
    skills: z.array(z.string()),
    /** MCP servers of the run's mode (effective config `mcp.<mode>` for the provider). */
    mcp: z.array(RunMcpStamp),
    /** sha256 (16 hex) of the effective config at creation. */
    config_hash: z.string().nullable(),
    /** Why the run got its provider/model/effort (model policy, SPEC §17.23, task 175); null on older runs. */
    model_reason: z.string().nullable().optional(),
    /**
     * The `model_policy.rules` entry that decided the model (VM-1674): `rule 4: modes dev · sizes S · providers claude →
     * model claude-sonnet-5-5`; absent when the model table's cell, a lane model, a task override or the fallback decided.
     */
    model_rule: z.string().nullable().optional(),
    /**
     * The task's or lane's run profile that set fields of the choice (VM-1911): `task VM-12 run profile: account
     * claude-b, effort max`; absent without a profile. Precedence: task > lane > rules > the model table's cell.
     */
    model_profile: z.string().nullable().optional(),
    /** The account a run profile pinned the run to (VM-1911): a setup retry that moves the run keeps it. */
    account_pin: z.string().optional(),
    /**
     * The run draws a design variant (VM-504, VM-2302): its name and the account names it may use (empty = the
     * provider's accounts). Such a run has a slot of its own beside the project's work, and its automatic retries and
     * the resume of its kept session stay on these accounts. Absent on every other run.
     */
    design_variant: z.object({ name: z.string(), accounts: z.array(z.string()) }).optional(),
    /**
     * The run profile the run was started for (VM-1912, `runProfileKey`: `account=… model=… effort=…`); absent = a
     * plain run. `tasks/next` and a run's `task start` give it only tasks whose effective profile has this key.
     */
    run_profile: z.string().optional(),
    /**
     * Why the run got its account (VM-968, VM-1728): its priority, or among equal priorities each candidate's score, e.g.
     * `claude-b by balanced: claude-b 0.36 (5h 3% +2%, 7d 34%) · claude-a 0.62 (…)`; absent on older runs.
     */
    account_reason: z.string().nullable().optional(),
    /**
     * The vibem CLI the run used (task 302): hash of the node's CLI bundle mounted first on PATH, or null when the run
     * image's own (possibly older) build was used.
     */
    vibem_cli: z.string().nullable().optional(),
    /**
     * What the node's host runtime could not enforce for this run (VM-2167: the macOS host runtime has no cgroup
     * limits, NoNewPrivileges, mount or network namespace). Absent when everything was enforced.
     */
    isolation_gaps: z.array(z.string()).optional(),
    /**
     * The owner started the run anyway although its node's allocatable resources were taken (task VM-177): what was
     * short (`memory: 4096 MB requested by 2 active runs + 2048 MB > 6014 MB`). Absent when it fitted.
     */
    overcommit: z.string().nullable().optional(),
    /**
     * What the node's settings capped or changed for this run (task VM-134: node settings are a ceiling): per-run max,
     * network ceiling, Docker-in-run, device/GPU passthrough (`network full narrowed to allowlist by pi-1's ceiling`).
     * Absent when nothing was capped.
     */
    node_caps: z.array(z.string()).optional(),
    /**
     * The node's automatic mounts this run got (task VM-135): `source → target (ro|rw)`; and the names of the node env
     * vars it got (values are never stamped). Absent when the node has none for the run. `skipped`: why the node left
     * an optional mount out of the run (task VM-3074).
     */
    node_mounts: z
      .array(
        z.object({
          source: z.string(),
          target: z.string(),
          mode: z.enum(['ro', 'rw']),
          skipped: z.string().optional(),
        }),
      )
      .optional(),
    node_env: z.array(z.string()).optional(),
    /**
     * The run raised its own guard once (VM-445): `tasks_created` from the mode's limit to `to`; the run's limit is
     * exactly `to` afterwards. Absent when it did not.
     */
    guard_raise: z
      .object({ key: z.literal('tasks_created'), from: z.int(), to: z.int(), reason: z.string(), at: z.string() })
      .optional(),
    /**
     * A guard hit that paused the run (VM-1763, SPEC §17.19): further calls of that kind (`api_calls`: every call) are
     * refused while `who` (the project's controller, or the owner for owner-only guards) decides to raise the limit
     * once or end the run cleanly; unanswered past `until` the run ends cleanly (a soft stop). Absent when none is
     * pending.
     */
    guard_hold: z
      .object({
        guard: z.enum(GUARD_KIND_NAMES),
        limit: z.int(),
        count: z.int(),
        /** The highest limit the decider may raise it to (bounded by `guards.level`). */
        max: z.int(),
        who: z.enum(['controller', 'owner']),
        at: z.string(),
        until: z.string(),
      })
      .optional(),
    /** What became of the run's guard holds (VM-1763): raised (`to`), ended, or ended because nobody answered. */
    guard_decisions: z
      .array(
        z.object({
          guard: z.enum(GUARD_KIND_NAMES),
          decision: z.enum(['raise', 'end', 'timeout']),
          from: z.int(),
          to: z.int().nullable(),
          by: z.string(),
          reason: z.string(),
          at: z.string(),
        }),
      )
      .optional(),
    /**
     * A soft stop (VM-1656, SPEC §17.19): a stop that is not the owner's was steered into the session ("stop now:
     * commit, write the handoff, end") at `at`; the hard stop follows at `until` unless the run ended before. `kind`
     * says who asked (`guard`, `budget`, `controller`, `system`; `context` = past the critical context threshold,
     * VM-1679). Absent when the run had none.
     */
    soft_stop: z
      .object({
        kind: z.enum(['guard', 'budget', 'controller', 'system', 'context', 'finish']),
        reason: z.string(),
        actor: z.string(),
        at: z.string(),
        until: z.string(),
      })
      .optional(),
    /**
     * A stop that could not reach the run's node (VM-2014): the node was disconnected (its agent restarting for an
     * update, or not reconnected yet after a master restart). The run keeps running with the stop pending and the
     * master sends it when the node reports the session again (or on the next 30 s tick); a node that stays away past
     * the unreachable grace loses the run as before. A controller refresh stores it for the moment its stop is on
     * the way (VM-2363). `kill` = the stop was a kill. Absent when none is pending.
     */
    stop_pending: z
      .object({
        reason: z.string(),
        actor: z.string(),
        kill: z.boolean(),
        at: z.string(),
      })
      .optional(),
    /**
     * The run ended with work its node could not push yet (VM-2283): the node keeps the session dir and may fetch git
     * credentials to save it, as for a lost run. Removed once the node reports the work saved.
     */
    work_kept: z.object({ at: z.string() }).optional(),
    /**
     * "Finish and stop" (VM-1713, SPEC §17.19): the owner (or a controller, or a node drain) asked the run at `at` to
     * finish its current task (`task_key`, null = none in progress), take no new one (409 `finish_requested`) and end;
     * a succeeded end says "finished on request". Past `until` (`modes.<mode>.finish_timeout_minutes`) it gets a soft
     * stop (kind `finish`). `delivered: false` = the session takes no live input (only the 409 tells it). Cancel
     * removes it. Absent when the run had none.
     */
    finish_request: z
      .object({
        actor: z.string(),
        reason: z.string(),
        task_key: z.string().nullable(),
        at: z.string(),
        until: z.string(),
        delivered: z.literal(false).optional(),
      })
      .optional(),
    /**
     * The context warning (VM-1679, `context_limits.<mode>.warn`): the session's context reached `tokens` of the
     * `threshold` at `at` and the run was told to finish its step, hand over and end; it takes no new task (409
     * `context_limit`) and a succeeded end says "context limit". Absent when the run never reached it.
     */
    context_warn: z
      .object({
        tokens: z.int(),
        threshold: z.int(),
        window: z.int().nullable(),
        at: z.string(),
        /** False when the session takes no live input (Codex exec, VM-1681): only the 409 tells it. */
        delivered: z.literal(false).optional(),
      })
      .optional(),
    /**
     * Automatic retries of setup failures (VM-1744, SPEC §6.4): each time the run failed before its agent started
     * with a transient cause (clone stall or cut, 5xx, timeout), when, why, on which node and when it is dispatched
     * again (`retry_at`). `next_at` is set while the run waits `queued` for its next dispatch, null otherwise. Absent
     * when it had none.
     */
    /**
     * The start named the run's node (by hand, the lane's node or a danger session's, VM-1813): automatic setup retries
     * keep it instead of trying another node. Absent otherwise.
     */
    node_pinned: z.boolean().optional(),
    setup_retry: z
      .object({
        attempts: z.array(
          z.object({ at: z.string(), reason: z.string(), node_id: z.string().nullable(), retry_at: z.string() }),
        ),
        next_at: z.string().nullable(),
      })
      .optional(),
    /**
     * The run's time limit at start (task VM-171): `modes.<mode>.max_run_minutes` when it was dispatched; null = none
     * (controller/chat). A later config change applies to the next runs only; the owner's live `control.max_run_minutes`
     * wins. Absent on runs from before.
     */
    max_run_minutes: z.number().int().nullable().optional(),
    /**
     * The GPUs dispatch gave the run (task VM-273, after the node's `runtime.gpus` ceiling): device label, vendor, the
     * vendor tool's index and the render node. Absent when the run got none.
     */
    /** The run's permissions as fixed at dispatch (task VM-900); absent on runs from before and on controllers. */
    permissions: RunPermissionsStamp.optional(),
    gpus: z
      .array(
        z.object({
          label: z.string(),
          vendor: z.enum(GPU_VENDORS),
          index: z.int().min(0).nullable(),
          path: z.string(),
        }),
      )
      .optional(),
  }),
  'What shaped a run (SPEC §17.7)',
);
export type RunStamps = z.infer<typeof RunStamps>;

export const EMPTY_RUN_STAMPS: RunStamps = {
  vibem_version: null,
  node_version: null,
  cli_version: null,
  cli_source: null,
  image: null,
  host_fingerprint: null,
  prompt_hash: null,
  prompt_blocks: [],
  options_hash: null,
  skills: [],
  mcp: [],
  config_hash: null,
  model_reason: null,
};

const ResourceAmounts = z.object({
  cpus: z.number(),
  memory_mb: z.number(),
  pids: z.number(),
  disk_gb: z.number(),
});
/**
 * A run's resources (SPEC §4.7.1, task 212): `limits` enforced by Docker (memory = memory+swap, CPU quota, PIDs; disk
 * measured, stop at 100 %), `requests` reserved on the node by placement (a missing request = the limit).
 */
export const RunResources = named(
  'RunResources',
  z.object({
    limits: ResourceAmounts,
    requests: ResourceAmounts,
    /**
     * Limits that were automatic (config null = the node's per-run max, task VM-130), and how the node's limits shaped
     * them (a configured limit capped at the per-run max, an automatic one shared with the other active runs).
     */
    auto: z.array(z.enum(['cpus', 'memory_mb'])).optional(),
    notes: z.array(z.string()).optional(),
    /** GPUs the run asked for (task VM-271): its task's `requirements.gpu`, else the config `resources.limits.gpu`. */
    gpu: GpuRequest.optional(),
    /**
     * Where a limit other than the config's came from (task VM-322): `oom_retry` = the automatic retry of a run killed
     * for memory, with 1.5× its limit; `oom_retry_of` = that run.
     */
    limit_source: z.enum(['oom_retry']).optional(),
    oom_retry_of: Ulid.optional(),
    /**
     * Sibling containers' share of `requests` (task VM-860): a runbook's `requires.resources` for heavy test services.
     * Included in `requests` (placement reserves it) but not in `limits`: the services run beside the run container.
     */
    services: z.object({ cpus: z.number(), memory_mb: z.number(), pids: z.number() }).optional(),
  }),
);
export type RunResources = z.infer<typeof RunResources>;

/**
 * Memory a run used (task VM-441): its peak (cgroup `memory.peak`, else the highest sample the node took; the limit
 * for a run killed for memory), the effective limit, and whether it was killed for memory. `peak_memory_mb` null =
 * the node could not measure it (e.g. a host run whose unit was gone).
 */
export const RunResourcesUsed = named(
  'RunResourcesUsed',
  z.object({
    peak_memory_mb: z.number().nonnegative().nullable(),
    limit_mb: z.number().positive().nullable(),
    oom: z.boolean(),
    /**
     * Processes/threads (task VM-758): peak (null = not measured), the pids limit, and how often the limit refused a
     * new process or thread (> 0 = the run hit `resources.limits.pids`). Absent for runs before it.
     */
    pids_peak: z.int().nonnegative().nullable().optional(),
    pids_limit: z.int().positive().nullable().optional(),
    pids_refused: z.int().nonnegative().optional(),
  }),
);
export type RunResourcesUsed = z.infer<typeof RunResourcesUsed>;

/**
 * Manual control state of a running run (SPEC §17.29, task 184): paused since, and the live limits / time limit the
 * owner or a controller changed (null = as started).
 */
export const RunControlState = named(
  'RunControlState',
  z.object({
    paused_at: Timestamp.nullable(),
    max_run_minutes: z.int().positive().nullable(),
    cpus: z.number().positive().nullable(),
    memory_mb: z.int().positive().nullable(),
  }),
);
export type RunControlState = z.infer<typeof RunControlState>;

/** A manual control action (task 184): `POST /runs/:id/control`, node message `run.control`. */
export const RunControlAction = named(
  'RunControlAction',
  z.discriminatedUnion('action', [
    z.object({ action: z.literal('pause') }),
    z.object({ action: z.literal('resume') }),
    /** SIGTERM (then SIGKILL after `grace_s`, default 5) to a process of the run, or its whole process group. */
    z.object({
      action: z.literal('kill'),
      pid: z.int().min(2),
      group: z.boolean().optional(),
      signal: z.enum(['TERM', 'KILL', 'INT']).optional(),
      grace_s: z.int().min(0).max(120).optional(),
    }),
    /** Stop and remove a child container the run started (test stacks, §17.28). */
    z.object({ action: z.literal('stop_container'), container: z.string().min(1).max(128) }),
    /** Live CPU/memory limits within the node's per-run maximum. */
    z.object({
      action: z.literal('limits'),
      cpus: z.number().positive().max(256).optional(),
      memory_mb: z.int().min(64).max(1_048_576).optional(),
    }),
    /** New time limit, counted from the run's start (shorter than the time it already ran → it stops now). */
    z.object({
      action: z.literal('time_limit'),
      max_run_minutes: z
        .int()
        .min(1)
        .max(7 * 24 * 60),
    }),
    /**
     * Sleep (task VM-957, node protocol 38): an interactive controller/chat session goes idle now — after its current
     * turn when one runs. Its container goes away, the session is kept and the next message resumes it (`--resume`).
     */
    z.object({ action: z.literal('sleep') }),
  ]),
);
export type RunControlAction = z.infer<typeof RunControlAction>;

/** Shortest interval between two push-on-demand requests of one run (task VM-154); a sooner one gets 429. */
export const RUN_PUSH_MIN_INTERVAL_S = 60;

/**
 * One repo's outcome of a push on demand (task VM-154): `pushed` (the run branch is on the remote at `sha`),
 * `up_to_date` (this sha was already pushed by an earlier request), `nothing` (no commits since the session base) or
 * `error` (the node's git message).
 */
export const RunPushRepoResult = named(
  'RunPushRepoResult',
  z.object({
    repo: z.string(),
    branch: z.string(),
    status: z.enum(['pushed', 'up_to_date', 'nothing', 'error']),
    /** The branch tip that is on the remote now (`pushed`, `up_to_date`). */
    sha: z.string().nullable(),
    /** Commits of the run on the branch since the session base. */
    commits: z.int().min(0),
    error: z.string().max(2000).nullable(),
  }),
);
export type RunPushRepoResult = z.infer<typeof RunPushRepoResult>;

/**
 * Last guard of a run's push (task VM-675): the node does not push a run branch whose new commits add a file over
 * this size or a file named like a core dump; the branch stays on the node and the master raises an inbox item.
 */
export const PUSH_FILE_LIMIT_BYTES = 50 * 1024 * 1024;
/** Start of the node's error for such a refused push (post-run `git_errors`, push on demand `error`). */
export const PUSH_REFUSED = 'push refused:';
/** Core dump names of the default `core_pattern` and BSD style: `core`, `core.<digits>`, `*.core`. */
export function isCoreDumpPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return /^core(\.\d+)?$/.test(name) || (name.endsWith('.core') && name.length > 5);
}

/**
 * `POST /runs/:id/push` (task VM-154): the node pushed the run's own branch of every writable code repo of the session
 * now (committed work only, never force, never another branch); one entry per repo.
 */
export const RunPushResult = named(
  'RunPushResult',
  z.object({
    run_id: Ulid,
    at: Timestamp,
    repos: z.array(RunPushRepoResult).max(100),
  }),
);
export type RunPushResult = z.infer<typeof RunPushResult>;

/**
 * The run branch tip a repo's remote has (task VM-944): recorded when a push of the run's own branch went through the
 * master's git proxy (`agent`: the session's own `git push`, VM-806; `node`: push on demand, post-run push, salvage)
 * or the node answered a push on demand with `pushed`/`up_to_date`.
 */
export const RunPushedTip = named(
  'RunPushedTip',
  z.object({
    branch: z.string(),
    sha: z.string(),
    at: Timestamp,
    by: z.enum(['agent', 'node']),
  }),
);
export type RunPushedTip = z.infer<typeof RunPushedTip>;

/**
 * The pipeline step a run works on (task VM-1190, SPEC §17.45.10): an `agent` step's run gets its instruction and the
 * inputs' values instead of the task loop, and reports a verdict. Set by the pipeline executor only, never by the API.
 */
export const RunPipelineStep = named(
  'RunPipelineStep',
  z.object({
    pipeline_run_id: Ulid,
    pipeline: z.string(),
    step: z.string(),
    instruction: z.string(),
    /** Input name (a var, or `step.key` of an earlier step's output) → its value. */
    inputs: z.record(z.string(), z.string()),
    /**
     * A `research` step's dev run (VM-1905): the task type whose rules it follows (`task_types.research`: guards, path
     * guard, filing). Absent = the run's mode's rules (a `test` step, and research-mode runs recorded before).
     */
    kind: z.enum(['research']).optional(),
  }),
);
export type RunPipelineStep = z.infer<typeof RunPipelineStep>;

/** `vibem verdict pass|fail -m <why>` of a pipeline step's run (task VM-1190): the step's result. */
export const RunVerdict = named(
  'RunVerdict',
  z.object({
    result: z.enum(['pass', 'fail']),
    message: z.string(),
    at: Timestamp,
  }),
);
export type RunVerdict = z.infer<typeof RunVerdict>;

/** `POST /runs/:id/verdict` (task VM-1190): the run's own verdict; a later one replaces it. */
export const RunVerdictRequest = named(
  'RunVerdictRequest',
  z.strictObject({
    result: z.enum(['pass', 'fail']),
    message: z.string().trim().min(1).max(4000),
  }),
);
export type RunVerdictRequest = z.infer<typeof RunVerdictRequest>;

/**
 * One writable repo of a running run's session, read by its node (task VM-944, protocol 39 `run.git_status`): the run
 * branch, its commits since the session base and the newest one. `shas` = the commit ids, newest first (at most
 * {@link RUN_GIT_STATUS_MAX_SHAS}); `error` = the node could not read the repo (the other fields are then empty).
 */
export const RunGitStatusRepo = named(
  'RunGitStatusRepo',
  z.object({
    repo: z.string(),
    branch: z.string(),
    commits: z.int().min(0),
    sha: z.string().nullable(),
    message: z.string().max(1000).nullable(),
    shas: z.array(z.string()).max(500),
    error: z.string().max(2000).nullable(),
  }),
);
export type RunGitStatusRepo = z.infer<typeof RunGitStatusRepo>;
/** Commit ids a node sends per repo in `run.git_status` (enough to place the pushed tip among them). */
export const RUN_GIT_STATUS_MAX_SHAS = 500;

/**
 * `GET /runs/:id/git` (task VM-944): per writable repo the run branch, its local commits (count, newest sha) and the
 * pushed state. `source`: `node` = read from the running session now (at most every
 * {@link RUN_GIT_STATUS_MIN_INTERVAL_S} s per run; `at` says when), `run` = the run's recorded post-run git (ended runs),
 * `none` = nothing known (queued, no node, an outdated or unreachable node: `error` says why).
 */
export const RunGitStatus = named(
  'RunGitStatus',
  z.object({
    run_id: Ulid,
    at: Timestamp.nullable(),
    source: z.enum(['node', 'run', 'none']),
    error: z.string().max(2000).nullable(),
    repos: z
      .array(
        z.object({
          repo: z.string(),
          branch: z.string(),
          /** Commits of the run on the branch since the session base. */
          commits: z.int().min(0),
          /** The newest local commit; null = none yet. */
          sha: z.string().nullable(),
          message: z.string().nullable(),
          /** The tip the remote has, when a push was recorded (`Run.pushed`). */
          pushed: RunPushedTip.nullable(),
          /**
           * Local commits newer than the pushed tip (all of them before the first push); null = unknown (the pushed tip
           * is not among the branch's commits, e.g. the run rewrote its branch).
           */
          unpushed: z.int().min(0).nullable(),
          error: z.string().max(2000).nullable(),
        }),
      )
      .max(100),
  }),
);
export type RunGitStatus = z.infer<typeof RunGitStatus>;
/** The page polls `GET /runs/:id/git`: the node is asked at most this often per run, else the last answer is served. */
export const RUN_GIT_STATUS_MIN_INTERVAL_S = 20;

/** A message is text, attachments (task 537) or both. */
function hasContent(b: { text: string; attachments?: readonly unknown[] | undefined }): boolean {
  return b.text.length > 0 || (b.attachments?.length ?? 0) > 0;
}

/** `POST /runs/:id/steer` (task 316): a message into the running session, seen by the agent at its next turn. */
export const RunSteerRequest = named(
  'RunSteerRequest',
  z
    .object({ text: z.string().trim().max(4000), attachments: MessageAttachments.optional() })
    .refine(hasContent, { message: 'a message needs text or attachments', path: ['text'] }),
);
export type RunSteerRequest = z.infer<typeof RunSteerRequest>;

/** `POST /runs/:id/input` body (task 360): a user message to a controller/chat session (resumes an idle one). */
export const RunInputRequest = named(
  'RunInputRequest',
  z
    .object({ text: z.string().trim().max(20_000), attachments: MessageAttachments.optional() })
    .refine(hasContent, { message: 'a message needs text or attachments', path: ['text'] }),
);
export type RunInputRequest = z.infer<typeof RunInputRequest>;

/**
 * Delivery state of a message to an interactive session (task VM-172): `queued` (held on the master while the session
 * is busy: a turn or compaction running, letting go, resuming) → `delivered` (written into the session at a turn end,
 * or resuming it) or `dropped` (cancelled by its sender, or the session ended first).
 */
export const RUN_INPUT_STATES = ['queued', 'delivered', 'dropped'] as const;
export type RunInputState = (typeof RUN_INPUT_STATES)[number];

export const RunInputRecord = named(
  'RunInputRecord',
  z.object({
    id: z.string(),
    run_id: z.string(),
    text: z.string(),
    /** Who sent it (`owner`, `controller:<run>`, …). */
    actor: z.string(),
    state: z.enum(RUN_INPUT_STATES),
    created_at: Timestamp,
    delivered_at: Timestamp.nullable(),
    dropped_at: Timestamp.nullable(),
    /** Why it was dropped: `cancelled` by its sender, or `session ended`. */
    drop_reason: z.string().nullable(),
    /**
     * Messages that went into the session together as one input share this id (the first one's; task VM-1416). Absent
     * for a message that went in alone.
     */
    group: z.string().optional(),
    /** The chat request it answers (task VM-3158): the chat shows it on that widget, not as a message. */
    chat_request_id: z.string().optional(),
    /** The request from a run it is about (task VM-3159): the chat shows it on that card, not as a message. */
    controller_event_id: z.string().optional(),
  }),
);
export type RunInputRecord = z.infer<typeof RunInputRecord>;

/** `GET /runs/:id/inputs` (task VM-172): the queued messages, then the latest delivered/dropped ones (oldest first). */
export const RunInputList = named('RunInputList', z.object({ busy: z.boolean(), items: z.array(RunInputRecord) }));
export type RunInputList = z.infer<typeof RunInputList>;

/**
 * A message to a project or global controller held while the controller's account is at its usage limit (task VM-645):
 * persisted, delivered in order once the limit resets (or at once on another free account of the provider).
 */
export const ControllerPendingMessage = named(
  'ControllerPendingMessage',
  z.object({
    id: z.string(),
    project_id: z.string(),
    text: z.string(),
    /** Who sent it (`owner`, `run:<id>`, `system`, …). */
    actor: z.string(),
    /** The inbox item it belongs to (a run request, a design review), else null. */
    inbox_item_id: z.string().nullable(),
    /** Why it waits: the limit message of the account or the failed turn. */
    reason: z.string(),
    /** When the limit resets, as far as known (null: unknown, e.g. credits exhausted). */
    limited_until: Timestamp.nullable(),
    /** The controller got it already in a turn that failed on the limit; it goes in again. */
    redelivery: z.boolean(),
    created_at: Timestamp,
    /** The global controller chat it goes to (VM-2120); null/absent = the main chat. */
    chat_id: z.string().nullable().optional(),
  }),
);
export type ControllerPendingMessage = z.infer<typeof ControllerPendingMessage>;

/** `GET /projects/:id/controller/pending` · `/controller/pending` (task VM-645): the controller's held messages. */
export const ControllerPendingList = named(
  'ControllerPendingList',
  z.object({
    /** Until when the controller is at its usage limit (null: not limited now, or the reset is unknown). */
    limited_until: Timestamp.nullable(),
    /** Oldest first. */
    items: z.array(ControllerPendingMessage),
  }),
);
export type ControllerPendingList = z.infer<typeof ControllerPendingList>;

/** The main chat's id in the chat list and the `chat` query (VM-2120); its runs store `chat_id` null. */
export const MAIN_CONTROLLER_CHAT = 'main';

/** `?chat=` of the global controller's routes (VM-2120): one of its chats; absent or `main` = the main chat. */
export const ControllerChatQuery = named(
  'ControllerChatQuery',
  z.object({ chat: z.string().trim().min(1).max(40).optional() }),
);
export type ControllerChatQuery = z.infer<typeof ControllerChatQuery>;

/** One chat with the global controller (VM-2120): its own chain of controller sessions. */
export const ControllerChat = named(
  'ControllerChat',
  z.object({
    /** `main` for the main chat, else the chat's id. */
    id: z.string(),
    title: z.string(),
    /** The main chat gets the events nobody addressed (inbox cards, health items, notices); it cannot be closed. */
    main: z.boolean(),
    /** Null for the main chat (it always exists). */
    created_at: Timestamp.nullable(),
    created_by: z.string().nullable(),
    /** Its current session (not ended), else null: the next message starts one. */
    run_id: z.string().nullable(),
    /** That session's status (`running` = working or waiting for input, `idle` = sleeping); null without one. */
    status: RunStatus.nullable(),
    /** Its newest session in any state (the history to show), else null. */
    last_run_id: z.string().nullable(),
    /** Its current session is in a turn (VM-2117: the list's "working" state; `running` and not in a turn = active). */
    working: z.boolean().optional(),
    /**
     * When something last happened in it (VM-2117): its newest session's latest activity event — a message in, a turn
     * reported, a request — else that session's start; null without a session. The UI marks a chat unread by it.
     */
    last_activity_at: Timestamp.nullable().optional(),
    /** Why messages wait for this chat (VM-3181: no room on its node, a usage limit, a starting session); null = none. */
    waiting: z.string().nullable().optional(),
  }),
);
export type ControllerChat = z.infer<typeof ControllerChat>;

/** `GET /controller/chats` (VM-2120): the open chats, the main chat first, then oldest first. */
export const ControllerChatList = named(
  'ControllerChatList',
  z.object({
    items: z.array(ControllerChat),
    /** Most open chats, the main one included: `sessions.global_controller_chats` (VM-3181). */
    limit: z.number().int().positive(),
  }),
);
export type ControllerChatList = z.infer<typeof ControllerChatList>;

/** `POST /controller/chats` (VM-2120): a new chat, optionally opened with its first message. */
export const ControllerChatCreate = named(
  'ControllerChatCreate',
  z.object({
    title: z.string().trim().min(1).max(120).optional(),
    /** The first message: starts the chat's session at once. */
    text: z.string().trim().min(1).max(20_000).optional(),
  }),
);
export type ControllerChatCreate = z.infer<typeof ControllerChatCreate>;

/**
 * `PATCH /controller/chats/:chat` (VM-2117): rename a chat (the main one too), and/or make it the main chat (`main:
 * true`; the former main chat stays open as an ordinary chat and can be closed then).
 */
export const ControllerChatPatch = named(
  'ControllerChatPatch',
  z
    .object({ title: z.string().trim().min(1).max(120).optional(), main: z.literal(true).optional() })
    .refine((b) => b.title !== undefined || b.main !== undefined, { message: 'nothing to change', path: ['title'] }),
);
export type ControllerChatPatch = z.infer<typeof ControllerChatPatch>;

/** `PATCH /runs/:id/inputs/:input_id` (task VM-172): new text of a message that is still queued. */
export const RunInputPatch = named('RunInputPatch', z.object({ text: z.string().trim().min(1).max(20_000) }));
export type RunInputPatch = z.infer<typeof RunInputPatch>;

/**
 * An edited message (task VM-1415): the owner changed their last message after it was sent. The session gets this line
 * in front of the new text, so it drops its answer to the earlier version; the chat strips it and marks the message
 * edited.
 */
export const EDITED_MESSAGE_PREFIX =
  '[The owner edited their previous message: disregard your answer to the earlier version and answer this one]\n\n';

export function editedMessage(text: string): string {
  return `${EDITED_MESSAGE_PREFIX}${text}`;
}

/** The text of an edited message without the line for the session, and whether it was one (task VM-1415). */
export function editedMessageOf(text: string): { text: string; edited: boolean } {
  return text.startsWith(EDITED_MESSAGE_PREFIX)
    ? { text: text.slice(EDITED_MESSAGE_PREFIX.length), edited: true }
    : { text, edited: false };
}

/**
 * `POST /runs/:id/compact` · `/projects/:id/controller/compact` · `/controller/compact` (task VM-79): compact the
 * session's context in place; `instructions` = what the summary should keep (`/compact <instructions>`).
 */
export const RunCompactRequest = named(
  'RunCompactRequest',
  z.object({ instructions: z.string().trim().max(2_000).optional() }),
);
export type RunCompactRequest = z.infer<typeof RunCompactRequest>;

/**
 * Providers whose sessions compact in place on `/compact` sent as input (task VM-79): Claude Code runs slash commands
 * from stream-json input. Codex `exec` has no compaction command over its JSON mode.
 */
export const COMPACT_PROVIDERS: ReadonlySet<string> = new Set(['claude']);

/**
 * Whether the session's CLI runs this input as its compaction command (VM-2352): it takes everything after `/compact`
 * as instructions for the summary, so the command never shares an input with a message.
 */
export function isCompactInput(provider: string, text: string): boolean {
  return COMPACT_PROVIDERS.has(provider) && /^\s*\/compact(?:\s|$)/.test(text);
}

/**
 * `POST /projects/:id/chats` (SPEC §10, task 80): a manual chat — a free interactive session in the project, opened
 * with its first message. Without `provider`/`model`/`effort` the `models.chat` cell of the dev provider decides (model policy); a
 * provider other than the dev profile's takes the `models.chat.<provider>` cell unless `model` is given.
 */
export const ChatStart = named(
  'ChatStart',
  z
    .object({
      text: z.string().trim().max(20_000),
      attachments: MessageAttachments.optional(),
      provider: Provider.optional(),
      model: z.string().trim().min(1).max(200).optional(),
      effort: z.enum(EFFORTS).optional(),
      node: z.string().optional(),
      /** Owner only: start even when the node's allocatable resources are taken (overcommit, task VM-177). */
      force: z.boolean().optional(),
    })
    .refine(hasContent, { message: 'a message needs text or attachments', path: ['text'] }),
);
export type ChatStart = z.infer<typeof ChatStart>;

/** Minutes without input after which an interactive session is let go (`idle`, resumable; task 360). */
export const INTERACTIVE_IDLE_MINUTES = 30;

/** `POST /runs/:id/stop` body (task 184): `kill` = at once instead of interrupt + grace period. */
export const RunStopRequest = named(
  'RunStopRequest',
  z.object({
    /** Stop at once (no grace period). */
    kill: z.boolean().optional(),
    /**
     * "Finish and stop" (VM-1713): the run finishes its current task, takes no new one, then ends (a soft stop after
     * `modes.<mode>.finish_timeout_minutes`). Only for running work runs.
     */
    finish: z.boolean().optional(),
    /** Lift a pending "Finish and stop" (VM-1713): the run is told to carry on. */
    cancel_finish: z.boolean().optional(),
  }),
);
export type RunStopRequest = z.infer<typeof RunStopRequest>;

/** Length limit of a chat's `title`. */
export const CHAT_TITLE_MAX = 200;

export const Run = named(
  'Run',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    mode: RunMode,
    node_id: Ulid.nullable(),
    account_id: Ulid.nullable(),
    provider: Provider,
    model: z.string(),
    effort: z.string(),
    image_digest: z.string().nullable(),
    status: RunStatus,
    reason: z.string().nullable(),
    task_ids: z.array(Ulid),
    /** Queue order; `started_at` stays null while queued. */
    created_at: Timestamp,
    started_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    usage: Usage,
    /** repo name → branch */
    branches: z.record(z.string(), z.string()),
    commits: z.array(RunCommit),
    progress: z.boolean(),
    transcript_ref: z.string().nullable(),
    /** Provider session id, for resume. */
    session_ref: z.string().nullable(),
    /**
     * Current context of the session (task VM-78): the latest model call's prompt + output as the provider reported
     * it; null = not known yet, or reset by a compaction until the next call.
     */
    context_tokens: z.number().int().nonnegative().nullable(),
    /** The model's context window for this session (reported, else the last known for its account and model). */
    context_window: z.number().int().positive().nullable(),
    takeover: z.boolean(),
    /** Parallel lane of the run (SPEC §17.35, task 475); null = the project's main stream. */
    lane_id: Ulid.nullable(),
    /** The run's container runs as root (config `run_as`; task 139). */
    as_root: z.boolean(),
    /**
     * The project had full machine access when the run was created (decision 67, task VM-36): host runs get passwordless
     * sudo, Docker runs are container root with default capabilities. Shown as a badge on every run.
     */
    full_access: z.boolean(),
    /**
     * Parallel test sessions (task VM-657): `gate` = this pass's gate session (runs the full quality gate), `tasks` =
     * verifies its tasks with targeted checks; null for other runs and when only one test session runs at a time.
     */
    test_role: z.enum(['gate', 'tasks']).nullable().optional(),
    /** Where it runs (config `runtime`, SPEC §3.4, task 467): a container, or a systemd unit on the node. */
    runtime: z.enum(['docker', 'host']),
    stamps: RunStamps,
    /** Requests and limits at creation; null for runs from before task 212. */
    resources: RunResources.nullable(),
    /** Manual control (pause, live limits, time limit; task 184); null = never controlled. */
    control: RunControlState.nullable(),
    /** What the run used, from its node's `run.exit` (task VM-441); null while it runs and from older nodes. */
    resources_used: RunResourcesUsed.nullable(),
    /**
     * repo name → the run branch tip its remote has (task VM-944), recorded at each push through the master's git proxy
     * and each push on demand; null/absent = no push recorded.
     */
    pushed: z.record(z.string(), RunPushedTip).nullable().optional(),
    /** The pipeline step the run works on (task VM-1190); null/absent for every other run. */
    pipeline_step: RunPipelineStep.nullable().optional(),
    /** Its verdict (`vibem verdict`); null until it gives one. */
    verdict: RunVerdict.nullable().optional(),
    /**
     * The run's summary (VM-1925: `vibem summary` or the one VibeMachine generated) of a dev, test, merge, research or
     * design run; only `GET /runs/:id` carries it (lists leave it out). Controller and chat summaries are memory.
     */
    summary: z.string().nullable().optional(),
    /** GET /runs/:id only. Guarded work defers integration until the run ends (VM-2002). */
    work_kind: z.enum(['dev', 'research', 'design']).optional(),
    /**
     * The global controller chat of a controller run (VM-2120): each chat is its own chain of controller sessions;
     * null/absent = the main chat (and every project controller's run).
     */
    chat_id: z.string().nullable().optional(),
    /**
     * Chats only (VM-2695): the first text message, whitespace collapsed, at most {@link CHAT_TITLE_MAX} characters;
     * null = it has none. `GET /runs` and `GET /runs/:id` compute it, events and answers of actions leave it out.
     */
    title: z.string().nullable().optional(),
  }),
  'One agent session in a container (SPEC §4.6)',
);
export type Run = z.infer<typeof Run>;

/** `GET /runs` */
export const RunListQuery = listQuery(
  {
    /** `filter[id]=` (VM-616): whether a run exists without a 404 (an unknown chat id is an expected state). */
    id: 'string',
    project_id: 'string',
    node_id: 'string',
    mode: 'enum',
    status: 'enum',
    provider: 'enum',
    model: 'string',
    reason: 'string',
    task_ids: 'array',
    lane_id: 'string',
    created_at: 'time',
    started_at: 'time',
    ended_at: 'time',
  },
  {
    project: z.string().optional(),
    node: z.string().optional(),
    status: RunStatus.optional(),
    mode: RunMode.optional(),
    since: z.iso.datetime().optional(),
    /** Created before this time (VM-1012: the Usage page's custom and previous periods). */
    until: z.iso.datetime().optional(),
  },
);
export type RunListQuery = z.input<typeof RunListQuery>;

/** Fields `GET /runs/stats` can group by (task 156). */
export const RUN_GROUP_FIELDS = [
  'project_id',
  'node_id',
  'account_id',
  'mode',
  'status',
  'provider',
  'model',
  'effort',
  'image_digest',
  'vibem_version',
  'node_version',
  'cli_version',
  'image',
  'prompt_hash',
  'options_hash',
  'config_hash',
  /** Each task of the run (a run of several tasks counts in each; null = no task; task VM-8). */
  'task_id',
] as const;
export type RunGroupField = (typeof RUN_GROUP_FIELDS)[number];

/** `GET /runs/stats`: the filters of `GET /runs` plus `group_by` (comma-separated {@link RUN_GROUP_FIELDS}). */
export const RunStatsQuery = named(
  'RunStatsQuery',
  z.object({
    project: z.string().optional(),
    node: z.string().optional(),
    status: RunStatus.optional(),
    mode: RunMode.optional(),
    provider: Provider.optional(),
    model: z.string().optional(),
    since: z.iso.datetime().optional(),
    /** Created before this time (VM-1012). */
    until: z.iso.datetime().optional(),
    /** 1-4 comma-separated {@link RUN_GROUP_FIELDS}. */
    group_by: z
      .string()
      .regex(/^\s*[a-z_]+\s*(?:,\s*[a-z_]+\s*){0,3}$/, `1-4 comma-separated fields of: ${RUN_GROUP_FIELDS.join(', ')}`),
  }),
);
export type RunStatsQuery = z.input<typeof RunStatsQuery>;
export type RunStatsParams = z.output<typeof RunStatsQuery>;

/** The fields of a `group_by` value, and the unknown names. */
export function parseRunGroupBy(value: string): { fields: RunGroupField[]; unknown: string[] } {
  const names = [
    ...new Set(
      value
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean),
    ),
  ];
  const known = (f: string): f is RunGroupField => (RUN_GROUP_FIELDS as readonly string[]).includes(f);
  return { fields: names.filter(known), unknown: names.filter((f) => !known(f)) };
}

/** Peak memory of a set of runs (task VM-442): measured runs, p50/p95 (nearest rank), max, OOM kills. */
export const PeakMemoryStats = named(
  'PeakMemoryStats',
  z.object({ runs: z.int(), p50_mb: z.number(), p95_mb: z.number(), max_mb: z.number(), oom: z.int() }),
);
export type PeakMemoryStats = z.infer<typeof PeakMemoryStats>;

/** One group of `GET /runs/stats`: counts per outcome and summed usage. */
export const RunGroup = named(
  'RunGroup',
  z.object({
    /** Group field → value (`null` = not stamped). */
    key: z.record(z.string(), z.string().nullable()),
    runs: z.int(),
    /** `succeeded`, `failed` and `other` count unattended runs only (dev, test, merge, research; task VM-410). */
    succeeded: z.int(),
    failed: z.int(),
    /** Other ended outcomes (stopped, limited, lost, …). */
    other: z.int(),
    /** Not ended: queued/starting/running (every mode), and work runs kept (`idle`) until their usage limit resets. */
    active: z.int(),
    /**
     * Ended or idle chat/controller sessions (task VM-410): ending a session is not a failure, so they count in no
     * success rate. `runs` = succeeded + failed + other + active + sessions.
     */
    sessions: z.int(),
    input: z.number(),
    output: z.number(),
    cache_read: z.number(),
    cache_write: z.number(),
    cost_usd: z.number(),
    /**
     * Summed wall-clock time (started → ended) of the group's ended runs that have both stamps (task VM-8). A work run
     * resumed after a usage limit counts from its first start, the wait for the reset included (VM-2502); a
     * chat/controller session counts its last segment.
     */
    duration_ms: z.number(),
    /** Ended runs counted in `duration_ms` (average = duration_ms / timed). */
    timed: z.int(),
    /**
     * Unattended runs (not chat/controller sessions) that ended within a minute of their first start (task VM-1655): a run
     * placed on an account at its limit ends that fast; `limited` = those that ended `limited`.
     */
    quick_ends: z.object({ runs: z.int(), limited: z.int() }).optional(),
    /** Peak memory of the group's runs that measured it (`resources_used`, task VM-442); null when none did. */
    peak_memory: PeakMemoryStats.nullable().optional(),
    /**
     * Peak processes/threads of the group's runs that measured it (task VM-758) and how many of them hit their pids
     * limit; null when none did.
     */
    peak_pids: z.object({ runs: z.int(), p95: z.int(), max: z.int(), limit_hit: z.int() }).nullable().optional(),
    /**
     * Ended test runs of the group and the tasks they verified or rejected (task VM-511); mean per test run =
     * tasks / runs. Absent when the group has no ended test run.
     */
    test_tasks: z.object({ runs: z.int(), tasks: z.int() }).optional(),
  }),
);
export type RunGroup = z.infer<typeof RunGroup>;

/** Fewest measured runs before a memory suggestion is made (task VM-442). */
export const MEMORY_SUGGESTION_MIN_RUNS = 5;

/**
 * `GET /projects/:id/memory-stats` (task VM-442): peak memory of the project's last runs per mode and overall, and a
 * suggested `resources.requests.memory_mb` (p50 × 1.25) / `resources.limits.memory_mb` (p95 × 1.25), each rounded up to
 * 128 MB; null with fewer than `MEMORY_SUGGESTION_MIN_RUNS` measured runs.
 */
export const ProjectMemoryStats = named(
  'ProjectMemoryStats',
  z.object({
    /** How many of the newest ended runs were looked at. */
    last: z.int(),
    /**
     * Per mode: the newest `last` runs of that mode (ended, or idle controller/chat sessions) and the measured default
     * request/limit its runs get when the config leaves `resources.*.memory_mb` unset (task VM-974; null = too few).
     */
    modes: z.array(
      PeakMemoryStats.extend({
        mode: z.string(),
        suggestion: z.object({ request_mb: z.int(), limit_mb: z.int() }).nullable().optional(),
      }),
    ),
    overall: PeakMemoryStats.nullable(),
    suggestion: z.object({ request_mb: z.int(), limit_mb: z.int() }).nullable(),
    /** Why there is no suggestion (too few measured runs). */
    reason: z.string().nullable(),
  }),
);
export type ProjectMemoryStats = z.infer<typeof ProjectMemoryStats>;

export const RunStats = named(
  'RunStats',
  z.object({
    group_by: z.array(z.string()),
    /** Largest groups first. */
    groups: z.array(RunGroup),
    total: z.int(),
  }),
  'Runs grouped by stamps (SPEC §17.7)',
);
export type RunStats = z.infer<typeof RunStats>;

/** `POST /projects/:id/runs` */
export const RunStart = named(
  'RunStart',
  z.object({
    /**
     * A work mode. Research and design are task types of dev runs (VM-1727): naming them is refused with a hint (VM-1905;
     * runs recorded in those modes stay readable, {@link RunMode}).
     */
    mode: z
      .enum(WORK_MODES, {
        error: (iss) =>
          (typeof iss.input === 'string' ? sideModeStartHint(iss.input) : null) ??
          `mode must be one of ${WORK_MODES.join(', ')}`,
      })
      .optional(),
    node: z.string().optional(),
    task: z.string().optional(),
    /** A dev run in this open lane (key or ULID, SPEC §17.35); a task of an open lane implies its lane. */
    lane: z.string().optional(),
    /**
     * Owner only: start even when the node's allocatable resources are taken (task VM-177). Placement skips only the
     * requests sum; every other filter (ready, runtime, labels, per-run max, temperature, disk, account) still applies.
     */
    force: z.boolean().optional(),
  }),
);
export type RunStart = z.input<typeof RunStart>;

/**
 * `POST /projects/:id/runs/preview` (task VM-499): what `POST /projects/:id/runs` with the same body would start now —
 * the same checks and placement, nothing created. The start's 409 refusals answer 200 {@link RunPreviewRefused}
 * (VM-1256); other refusals are the start's own errors.
 */
export const RunPreview = named(
  'RunPreview',
  z.object({
    mode: z.enum(SCHEDULED_MODES),
    /** Why this mode (`task in review`, `merge task`, `forced test`, …). */
    mode_reason: z.string(),
    provider: Provider,
    model: z.string(),
    effort: z.enum(EFFORTS),
    /** Why this model (`model table (dev, claude)`, a policy rule, a task override, the lane model). */
    model_reason: z.string(),
    node: z.object({ id: Ulid, name: z.string() }),
    /** The lane the run belongs to (dev runs of a lane task), null = the main stream. */
    lane: z.object({ id: Ulid, key: z.string(), name: z.string() }).nullable(),
    runtime: z.string(),
    /** Set when `force` overcommits the node: what is short. */
    overcommit: z.string().nullable(),
    /** One line per node: why it was taken or refused. */
    placement: z.array(z.string()),
    /** The account the run would use (VM-1191: an agent step's headroom check); absent from older masters. */
    account: z.object({ id: Ulid, name: z.string() }).nullable().optional(),
  }),
);
export type RunPreview = z.infer<typeof RunPreview>;

/**
 * What `POST /projects/:id/runs/preview` answers when the start would be refused with a 409 (VM-1256): an expected
 * state of the Start run confirm, so it answers 200 and the browser logs no failed request (VM-616). `code`, `message`
 * and `details` are the start's own 409 error (`details.reason`: `no_placement` with `forceable`, `budget_exceeded`,
 * `repo_without_remote`, …). 404 task/node and 403 `force` stay errors.
 */
export const RunPreviewRefused = named(
  'RunPreviewRefused',
  z.object({
    refused: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
  }),
);
export type RunPreviewRefused = z.infer<typeof RunPreviewRefused>;

/** `GET /projects/:id/next-mode` (task 47): the mode a run started now without `mode` would get (SPEC §6.2). */
export const NextModeView = named(
  'NextModeView',
  z.object({
    /** null: no work in any mode (a manual start still runs dev). */
    mode: WorkMode.nullable(),
    reason: z.string(),
    /** Pending pause points and the one that paused the project (task VM-175); absent when there are none. */
    pause: PauseState.optional(),
    /** The stored work cycles (VM-1607): the filling one and the one a test pass verifies. */
    cycles: ProjectCycles.optional(),
    /**
     * The review-queue limit (VM-2126, `workflow.max_review_tasks`; absent at 0 = off): dev tasks in review (counted as
     * `inputs.cycle.review`), the limit and whether it is reached — then dev is paused (no new dev task, no dev run
     * starts) and test runs start at once, in every `workflow.mode`.
     */
    review_queue: z.object({ review: z.int().min(0), limit: z.int().min(1), full: z.boolean() }).optional(),
    /**
     * `workflow.mode` direct (VM-1785): the project's current phase — dev, merge and test take turns and never overlap;
     * `idle` = nothing runs and nothing is due. Absent in parallel mode.
     */
    phase: z
      .object({
        current: z.enum(['dev', 'merge', 'test', 'idle']),
        /** When the current dev phase began (its first dev run's start); null outside a dev phase. */
        dev_since: Timestamp.nullable(),
        /** The dev phase's limit (`cycle.max_hours`): no new dev run starts after it, the merge and test phases follow. */
        max_hours: z.number(),
      })
      .optional(),
    inputs: z
      .object({
        /** Actionable work per mode (`vibem next` would find a task). */
        merge_work: z.boolean(),
        dev_work: z.boolean(),
        test_work: z.boolean(),
        /** Tasks in review. */
        review: z.int().min(0),
        /**
         * Why none of the tasks in review can be verified now (VM-1540: a merge held for the owner's review, an
         * unmerged branch, a pending dependency); absent otherwise. Test is not due on the counters while it is set.
         */
        test_held: z.string().optional(),
        /**
         * The review tasks no test run can take now, each with its first blocker (`VM-2168 waits for VM-2173 (blocked)`,
         * VM-2175); set with `test_held`, at most 20.
         */
        review_skipped: z.array(z.object({ key: z.string(), reason: z.string() })).optional(),
        /** Pending pre-merge gates (VM-1706): each makes a test due; absent when none. */
        pre_gates: z.int().min(0).optional(),
        /** Dev runs that ended since the last test run started (running ones do not count, VM-771). */
        dev_runs_since_test: z.int().min(0),
        /** The last test run's start; without one (`ever_tested` false) the first dev run's start. */
        last_test_at: Timestamp.nullable(),
        /** When the oldest untested dev run ended (VM-771; informational since VM-1606: `cycle` decides). */
        untested_since: Timestamp.nullable().optional(),
        ever_tested: z.boolean().optional(),
        /**
         * The filling work cycle (VM-1606; its size went with VM-1786): `max_hours` (the longest direct-mode dev
         * phase), dev tasks `in_progress` and in `review`, when the oldest of those review tasks moved into review.
         */
        cycle: z.object({
          max_hours: z.number(),
          in_progress: z.int().min(0),
          review: z.int().min(0),
          oldest_review_at: Timestamp.nullable(),
        }),
      })
      .optional(),
  }),
);
export type NextModeView = z.infer<typeof NextModeView>;

/** `POST /runs/:id/summary` */
export const RunSummary = named('RunSummary', z.object({ text: NonEmptyString }));
export type RunSummary = z.input<typeof RunSummary>;

/**
 * `POST /runs/:id/summary` answer: stored. `continue` (task VM-511) — a test run that wrote its summary while review
 * tasks still wait for it and time is left is told once to go on with `vibem next`.
 */
export const RunSummaryResult = named(
  'RunSummaryResult',
  z.object({
    ok: z.literal(true),
    continue: z.object({ waiting: z.int(), message: z.string() }).optional(),
  }),
);
export type RunSummaryResult = z.infer<typeof RunSummaryResult>;

/** `GET /runs/:id/transcript` (task 39). */
export const RunTranscriptQuery = named(
  'RunTranscriptQuery',
  z.object({
    /** `normalized` (default): entries with adapter events; `raw`: the provider output lines. */
    format: z.enum(['normalized', 'raw']).optional(),
    /** Only entries after this seq (the `next_after_seq` of the previous page). */
    after_seq: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(5000).optional(),
  }),
);
export type RunTranscriptQuery = z.input<typeof RunTranscriptQuery>;

export const RunTranscript = named(
  'RunTranscript',
  z.object({
    run_id: Ulid,
    format: z.enum(['normalized', 'raw']),
    items: z.array(
      z.union([
        z.object({ seq: z.int(), at: Timestamp, events: z.array(z.looseObject({ kind: z.string() })) }),
        z.object({ seq: z.int(), at: Timestamp, line: z.string() }),
      ]),
    ),
    /** Highest seq stored so far (grows while the run is live). */
    last_seq: z.int(),
    /** `after_seq` of the next page; null when everything stored so far was returned. */
    next_after_seq: z.int().nullable(),
  }),
);
export type RunTranscript = z.infer<typeof RunTranscript>;

/**
 * The run's system log (task VM-54, SPEC §6.5.1): the lifecycle steps of a run besides the agent's transcript — what
 * the master did (queued, placement, dispatch, end, merge) and what the node did (secrets, workspace, tools, image,
 * container, session, push), with times, durations, the step's output (git/docker stderr; redacted) and a fix hint
 * for a failed step.
 */
export const RUN_LOG_STEPS = [
  'queued',
  'placement',
  'dispatch',
  'secrets',
  'workspace',
  /** The project's files fetched to the node (VM-3075). */
  'files',
  'tools',
  'image',
  'container',
  'session',
  'push',
  'end',
  'merge',
  /** The master's git proxy for the run (VM-1570): ref listings, pack transfers queued, admitted and ended. */
  'git',
] as const;
export const RunLogStep = named('RunLogStep', z.enum(RUN_LOG_STEPS));
export type RunLogStep = z.infer<typeof RunLogStep>;
/** `started`: the step began (a later entry of the same step ends it); `info`: a fact without duration. */
export const RUN_LOG_STATES = ['started', 'ok', 'warn', 'failed', 'info'] as const;
export const RunLogState = named('RunLogState', z.enum(RUN_LOG_STATES));
export type RunLogState = z.infer<typeof RunLogState>;
/** Longest stored output of one step (the tail is kept). */
export const RUN_LOG_OUTPUT_MAX = 8000;

export const RunLogEntry = named(
  'RunLogEntry',
  z.object({
    seq: z.int(),
    step: RunLogStep,
    state: RunLogState,
    at: Timestamp,
    /** How long the step took (set on the entry that ends it). */
    duration_ms: z.int().min(0).nullable(),
    source: z.enum(['master', 'node']),
    /** One line: the node and account chosen, a cache hit, the exit code, … */
    detail: z.string().nullable(),
    /** The step's output (stderr tail, redacted), at most {@link RUN_LOG_OUTPUT_MAX} chars. */
    output: z.string().nullable(),
    /** What the owner can do about a failed step. */
    hint: z.string().nullable(),
  }),
);
export type RunLogEntry = z.infer<typeof RunLogEntry>;

export const RunLogQuery = named(
  'RunLogQuery',
  z.object({
    /** `text`: the log as plain text (download). */
    format: z.enum(['json', 'text']).optional(),
  }),
);
export type RunLogQuery = z.input<typeof RunLogQuery>;

export const RunLog = named(
  'RunLog',
  z.object({
    run_id: Ulid,
    items: z.array(RunLogEntry),
    /** The log as text (with `format=text`). */
    text: z.string().optional(),
  }),
);
export type RunLog = z.infer<typeof RunLog>;

/** `GET /usage` (task 157): usage time series from 1-minute buckets. */
export const UsageQuery = named(
  'UsageQuery',
  z.object({
    project: z.string().optional(),
    account: z.string().optional(),
    provider: Provider.optional(),
    model: z.string().optional(),
    /** ISO time or a duration back from now (`24h`, `7d`, `90m`); default 24h. */
    since: z.string().optional(),
    until: z.string().optional(),
    /** Bucket size of the series (default hour). */
    by: z.enum(['minute', 'hour', 'day']).optional(),
    /** `account`: the series also split per account, each point with `account_id` (VM-740). */
    group: z.enum(['account']).optional(),
  }),
);
export type UsageQuery = z.input<typeof UsageQuery>;

const UsageCounters = z.object({
  input: z.int(),
  output: z.int(),
  cache_read: z.int(),
  cache_write: z.int(),
  reasoning: z.int(),
  requests: z.int(),
  /** Sum of the known costs; usage records without a known cost are counted in `unpriced` instead. */
  cost_usd: z.number(),
  /** Usage records whose cost is unknown (no provider cost, no price in the table; task 223). */
  unpriced: z.int(),
});

export const UsageReport = named(
  'UsageReport',
  z.object({
    since: Timestamp,
    until: Timestamp,
    by: z.enum(['minute', 'hour', 'day']),
    /**
     * One point per bucket × provider × model (oldest first); with `group=account` per bucket × provider × model ×
     * account, each with `account_id` (null = usage without an account; an id may name a deleted account; VM-740).
     */
    series: z.array(
      UsageCounters.extend({
        bucket: Timestamp,
        provider: Provider,
        model: z.string(),
        account_id: z.string().nullable().optional(),
      }),
    ),
    totals: UsageCounters,
  }),
);
export type UsageReport = z.infer<typeof UsageReport>;

// ── Usage insights (SPEC §17.8.1, task VM-1007) ────────────────────────────

// Zod-free, so the CLI's `vibem usage` can import them from `@vibem/shared/light` (task VM-1068).
export { USAGE_GROUPS, type UsageGroup } from './usage-groups.js';
/** Run modes of interactive sessions, reported apart from the work of unattended runs. */
export const INTERACTIVE_MODES = ['controller', 'chat'] as const;

/** `GET /usage/breakdown`: usage of a period grouped by what the runs belong to. */
export const UsageBreakdownQuery = named(
  'UsageBreakdownQuery',
  z.object({
    project: z.string().optional(),
    /** ISO time or a duration back from now (`24h`, `7d`); default 24h. Whole hours: a start inside an hour counts it. */
    since: z.string().optional(),
    until: z.string().optional(),
    /** Default `project`. `task`: a run on several tasks is split equally among them. */
    group_by: z.enum(USAGE_GROUPS).optional(),
    /** `work`: unattended runs only; `sessions`: controller and chat sessions only; default both. */
    kind: z.enum(['all', 'work', 'sessions']).optional(),
    /** Most expensive groups returned (default 50, at most 500); the rest are summed in `rest`. */
    limit: z.coerce.number().int().min(1).max(500).optional(),
  }),
);
export type UsageBreakdownQuery = z.input<typeof UsageBreakdownQuery>;

export const UsageGroupRow = UsageCounters.extend({
  /** Id (or mode/model name) of the group; null = runs without one (no lane, task, account …, or a deleted run). */
  key: z.string().nullable(),
  /** Readable name: project slug, lane/milestone/task key, account name, model; `(none)` for null. */
  label: z.string(),
  runs: z.int(),
  /** Share of the period's cost (0–1). */
  share: z.number(),
  /**
   * What the group belongs to, for links (task VM-1009); set for `task`, `run`, `lane` and `milestone` groups with a
   * key. `project_id` of the task/run/lane/milestone; a run also names its mode, status, first task (and how many it
   * worked on), lane and account; a task its title.
   */
  context: z
    .object({
      project_id: z.string().nullable(),
      title: z.string().optional(),
      mode: RunMode.optional(),
      status: RunStatus.optional(),
      task: z.object({ id: z.string(), key: z.string() }).nullable().optional(),
      tasks: z.int().optional(),
      lane: z.object({ id: z.string(), key: z.string() }).nullable().optional(),
      account: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
    })
    .optional(),
});

export const UsageBreakdown = named(
  'UsageBreakdown',
  z.object({
    since: Timestamp,
    until: Timestamp,
    group_by: z.enum(USAGE_GROUPS),
    kind: z.enum(['all', 'work', 'sessions']),
    /** Most expensive first. */
    groups: z.array(UsageGroupRow),
    /** Groups beyond `limit`, summed; null when none were left out. */
    rest: UsageCounters.extend({ groups: z.int() }).nullable(),
    totals: UsageCounters,
    /** Unattended runs (dev, test, merge, research, design). */
    work: UsageCounters,
    /** Controller and chat sessions. */
    sessions: UsageCounters,
  }),
);
export type UsageBreakdown = z.infer<typeof UsageBreakdown>;

export const UsageEfficiencyQuery = named(
  'UsageEfficiencyQuery',
  z.object({
    project: z.string().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
  }),
);
export type UsageEfficiencyQuery = z.input<typeof UsageEfficiencyQuery>;

/** Why work spend counts as wasted (VM-1010): the run's end, or its task returned from review. */
export const WASTE_REASONS = ['failed', 'stopped', 'lost', 'returned'] as const;
export type WasteReason = (typeof WASTE_REASONS)[number];

const CostStats = z.object({ count: z.int(), total_usd: z.number(), mean_usd: z.number(), median_usd: z.number() });

/** End reason groups of the run ends in the usage efficiency report (VM-1681). */
export const RUN_END_GROUPS = ['context limit', 'context critical', 'other'] as const;
export type RunEndGroup = (typeof RUN_END_GROUPS)[number];
/** The end reason group of a run's `reason` (VM-1681). */
export function runEndGroup(reason: string | null | undefined): RunEndGroup {
  if (!reason) return 'other';
  if (reason === 'context limit') return 'context limit';
  return reason.startsWith('context critical') ? 'context critical' : 'other';
}

export const UsageEfficiency = named(
  'UsageEfficiency',
  z.object({
    since: Timestamp,
    until: Timestamp,
    /** Cost of the period: unattended runs and controller/chat sessions apart. */
    cost: z.object({ work_usd: z.number(), sessions_usd: z.number() }),
    /**
     * Work spend that produced nothing kept: runs that ended failed, stopped or lost, plus dev runs whose task was
     * returned (sent back from review to ready, in progress or backlog: the last dev run on it before the return).
     * Costs are of the period; `share` is of the work cost.
     */
    wasted: z.object({
      cost_usd: z.number(),
      share: z.number(),
      failed: z.object({ runs: z.int(), cost_usd: z.number() }),
      returned: z.object({ runs: z.int(), cost_usd: z.number() }),
      /** `failed` split by the run's end (failed, stopped, lost) and `returned`, each with runs and cost (VM-1010). */
      reasons: z.array(z.object({ reason: z.enum(WASTE_REASONS), runs: z.int(), cost_usd: z.number() })),
      /** The most expensive wasted runs (at most 20), for links (VM-1010). */
      runs: z.array(
        z.object({
          run_id: z.string(),
          project_id: z.string().nullable(),
          mode: RunMode.nullable(),
          status: RunStatus.nullable(),
          reason: z.enum(WASTE_REASONS),
          cost_usd: z.number(),
          /** The run's first task. */
          task: z.object({ id: z.string(), key: z.string() }).nullable(),
        }),
      ),
    }),
    /**
     * How the period's ended work runs ended (VM-1681): per status and end reason group — `context limit` (ended
     * itself past its context warning, VM-1679), `context critical` (soft-stopped past the critical threshold) or
     * `other` — with runs and period cost; most runs first.
     */
    ends: z.array(z.object({ status: RunStatus, reason: z.enum(RUN_END_GROUPS), runs: z.int(), cost_usd: z.number() })),
    /**
     * Tasks that reached done in the period and what all runs on them cost, all time (a run on several tasks is split
     * equally); overall and per task type.
     */
    finished_tasks: CostStats.extend({
      by_type: z.array(CostStats.extend({ type: z.enum(TASK_TYPES) })),
    }),
    /**
     * What prompt caching saved: cache-read tokens priced as fresh input minus their cache price, per model of the
     * price table; models without a price are listed in `unpriced_models`.
     */
    cache: z.object({
      cache_read: z.int(),
      /** Fresh input and cache-write tokens of the period, and the cache-read share of all input (VM-1010). */
      input: z.int(),
      cache_write: z.int(),
      share: z.number(),
      savings_usd: z.number(),
      by_model: z.array(z.object({ model: z.string(), cache_read: z.int(), savings_usd: z.number() })),
      unpriced_models: z.array(z.string()),
    }),
    /**
     * Per UTC day of the period: tasks that reached done and verified, and successful merges; the work cost of the day
     * and the median/mean cost of the tasks that reached done that day (as in `finished_tasks`; 0 without any; VM-1010).
     */
    throughput: z.array(
      z.object({
        day: z.string(),
        done: z.int(),
        verified: z.int(),
        merged: z.int(),
        work_usd: z.number(),
        done_median_usd: z.number(),
        done_mean_usd: z.number(),
      }),
    ),
  }),
);
export type UsageEfficiency = z.infer<typeof UsageEfficiency>;

// ── Live run monitor (SPEC §17.29, task 183) ───────────────────────────────

/** What a node sees of a run right now (`run.monitor` over the node channel). */
export const RunMonitorSnapshot = named(
  'RunMonitorSnapshot',
  z.object({
    run_id: Ulid,
    collected_at: Timestamp,
    /** The run container; null when it does not exist on the node. */
    container: z
      .object({
        id: z.string(),
        name: z.string(),
        state: z.string(),
        memory_mb: z.number().nullable(),
        memory_limit_mb: z.number().nullable(),
        /** The run's highest memory so far (task VM-441); absent from older nodes. */
        memory_peak_mb: z.number().optional(),
        pids: z.int().nullable(),
      })
      .nullable(),
    /** Processes inside the run (container PID namespace), the monitor's own exec left out. */
    processes: z.array(
      z.object({
        pid: z.int(),
        ppid: z.int(),
        state: z.string(),
        /** Since the previous snapshot (within a minute), else the average over the process lifetime. */
        cpu_pct: z.number(),
        rss_mb: z.number(),
        elapsed_s: z.int(),
        cmd: z.string(),
        /** Left running by the agent in the background (re-parented to the container's init). */
        background: z.boolean(),
      }),
    ),
    /** Listening TCP ports inside the run (preview through the tunnel, §17.10). */
    ports: z.array(z.object({ port: z.int(), address: z.string(), pid: z.int().nullable() })),
    /** Other containers labelled with the run (test stacks, task 180). */
    children: z.array(
      z.object({ id: z.string(), name: z.string(), image: z.string(), state: z.string(), kind: z.string().nullable() }),
    ),
    error: z.string().nullable(),
  }),
);
export type RunMonitorSnapshot = z.infer<typeof RunMonitorSnapshot>;

/** A background task of the run's session (task VM-240): from the transcript's `background_task` events. */
export const RunBackgroundTask = named(
  'RunBackgroundTask',
  z.object({
    /** The starting tool call's id. */
    id: z.string(),
    /** The CLI's task id once it answered (Claude: the id in "running in background with ID …"). */
    task_id: z.string().nullable(),
    /** The starting tool (`Bash`, `Monitor`, `Agent`). */
    tool: z.string().nullable(),
    description: z.string().nullable(),
    command: z.string().nullable(),
    status: z.enum(['started', 'running', 'completed', 'failed', 'killed']),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
    exit_code: z.int().nullable(),
    output_path: z.string().nullable(),
    summary: z.string().nullable(),
  }),
);
export type RunBackgroundTask = z.infer<typeof RunBackgroundTask>;

/** What the transcript says the run's session is doing (run monitor task 183; background and wake-ups task VM-240). */
export const RunAgentActivity = named(
  'RunAgentActivity',
  z.object({
    /** The last tool call in the transcript (the one running, or the last finished one). */
    last_tool: z.object({ name: z.string(), at: Timestamp }).nullable(),
    /** Subagent (Task/Agent tool) calls so far. */
    subagent_calls: z.int(),
    last_event_at: Timestamp.nullable(),
    /** Background tasks: open ones first (oldest first), then the 10 most recently finished. */
    background: z.array(RunBackgroundTask),
    /** The wake-up the session scheduled (cleared when the next turn starts or it is cancelled). */
    wake: z.object({ at: Timestamp, reason: z.string().nullable() }).nullable(),
    /** The session ended its turn and waits for its wake-up or a background task (between turns). */
    waiting: z.boolean(),
    /** The session's last turn ended and no new one started yet (task VM-185); absent from older masters. */
    turn_ended: z.boolean().optional(),
    /**
     * The session finished but did not exit: leftover background commands keep it alive (task VM-966). The node stops
     * it at `until` (`killed_at` once it did); null = none. Absent from older masters.
     */
    leftover: z
      .object({ until: Timestamp, commands: z.array(z.string()), killed_at: Timestamp.nullable() })
      .nullable()
      .optional(),
  }),
);
export type RunAgentActivity = z.infer<typeof RunAgentActivity>;

/** `GET /runs/:id/activity` (task VM-240): the session's activity without asking the node. */
export const RunActivityView = named('RunActivityView', RunAgentActivity.extend({ run_id: Ulid, status: RunStatus }));
export type RunActivityView = z.infer<typeof RunActivityView>;

/** `GET /runs/:id/monitor`: the node's snapshot plus what the transcript says the agent is doing. */
export const RunMonitor = named(
  'RunMonitor',
  RunMonitorSnapshot.extend({
    node_id: Ulid,
    node_name: z.string(),
    status: RunStatus,
    agent: RunAgentActivity,
    /**
     * Preview links of `ports` allowed by the project's `preview.ports` (§17.10): `origin` = `path` is the
     * `preview-open` link to the run's own origin (task 271/294); `path` = the sandboxed path mode (`preview.host: off`).
     */
    previews: z.array(z.object({ port: z.int(), path: z.string(), mode: z.enum(['origin', 'path']) })),
  }),
);
export type RunMonitor = z.infer<typeof RunMonitor>;

/**
 * `POST /runs/:id/guards/decide` (VM-1763): the controller (or the owner) decides a run paused at a guard — raise the
 * limit once to `to`, or end the run cleanly (it commits, hands off and pushes).
 */
export const GuardDecideBody = named(
  'GuardDecideBody',
  z.object({
    decision: z.enum(['raise', 'end']),
    to: z.int().min(1).max(10_000_000).optional(),
    reason: z.string().trim().min(3).max(500),
  }),
);
export type GuardDecideBody = z.input<typeof GuardDecideBody>;

export const GuardDecideResult = named(
  'GuardDecideResult',
  z.object({
    run_id: z.string(),
    guard: z.enum(GUARD_KIND_NAMES),
    decision: z.enum(['raise', 'end']),
    from: z.int(),
    to: z.int().nullable(),
  }),
  'A decision on a run paused at a guard',
);
export type GuardDecideResult = z.infer<typeof GuardDecideResult>;

/** `POST /runs/:id/guards/raise` (VM-445): a run raises its own `tasks_created` limit once. */
export const GuardRaiseBody = named(
  'GuardRaiseBody',
  z.object({
    key: z.literal('tasks_created'),
    to: z.int().min(1).max(1000),
    reason: z.string().trim().min(3).max(500),
  }),
);
export type GuardRaiseBody = z.input<typeof GuardRaiseBody>;

export const GuardRaiseResult = named(
  'GuardRaiseResult',
  z.object({ run_id: z.string(), key: z.literal('tasks_created'), from: z.int(), to: z.int() }),
  'A run raised its own guard',
);
export type GuardRaiseResult = z.infer<typeof GuardRaiseResult>;
