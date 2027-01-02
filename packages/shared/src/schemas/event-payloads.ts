/**
 * Event payload schemas and versions (SPEC §17.22). Every outbox event carries `type` + `schema_version`; the
 * payload (`data`) of each type is described here and published in the OpenAPI document (components
 * `<Type>EventV<n>`), so webhook/automation consumers can rely on it. A breaking change bumps the version and adds
 * a `downgrade` from the new to the previous version: consumers pinned to the previous version get converted
 * payloads for one release.
 */
import { z } from 'zod';
import { InboxItem } from './inbox.js';
import { named } from './registry.js';
import { Task } from './task.js';
import { Run, RunControlAction, RunControlState, RunLogEntry, RunPushRepoResult } from './run.js';
import { Ulid } from './common.js';
import { Account, AccountState } from './account.js';
import { Job } from './job.js';
import { Repo } from './repo.js';
import { RepoSettingValue } from './repo-settings.js';
import { Milestone } from './milestone.js';
import { Lane } from './lane.js';
import { Memory } from './memory.js';
import { Prompt } from './prompt.js';

export interface EventPayloadVersion {
  version: number;
  schema: z.ZodType;
}

export interface EventPayloadDef {
  type: string;
  current: EventPayloadVersion;
  /** The previous version and how to turn a current payload into it. */
  previous?: EventPayloadVersion & { downgrade(payload: unknown): unknown };
}

export class EventPayloadRegistry {
  private readonly defs = new Map<string, EventPayloadDef>();

  define(def: EventPayloadDef): this {
    if (this.defs.has(def.type)) throw new Error(`event type ${def.type} already defined`);
    if (def.previous && def.previous.version !== def.current.version - 1) {
      throw new Error(`${def.type}: previous version must be ${def.current.version - 1}`);
    }
    this.defs.set(def.type, def);
    return this;
  }

  get(type: string): EventPayloadDef | undefined {
    return this.defs.get(type);
  }

  types(): string[] {
    return [...this.defs.keys()];
  }

  /** Current schema version of a type (1 for types without a definition). */
  versionOf(type: string): number {
    return this.defs.get(type)?.current.version ?? 1;
  }

  /** Validates a payload against `type`@`version`; unknown types/versions are errors. */
  validate(type: string, version: number, payload: unknown): { ok: true } | { ok: false; error: string } {
    const def = this.defs.get(type);
    if (!def) return { ok: false, error: `no payload schema for event type ${type}` };
    const v = def.current.version === version ? def.current : def.previous?.version === version ? def.previous : null;
    if (!v) return { ok: false, error: `${type} has no schema version ${version}` };
    const res = v.schema.safeParse(payload);
    return res.success ? { ok: true } : { ok: false, error: res.error.issues.map((i) => i.message).join('; ') };
  }

  /**
   * Payload of `type` converted from `from` to `to` (same version → unchanged; one step down → `downgrade`).
   * Undefined when no conversion exists.
   */
  convert(type: string, payload: unknown, from: number, to: number): unknown {
    if (from === to) return payload;
    const def = this.defs.get(type);
    if (def?.previous && def.current.version === from && def.previous.version === to) {
      return def.previous.downgrade(payload);
    }
    return undefined;
  }
}

const loose = z.looseObject;
const v1 = (type: string, schema: z.ZodType): EventPayloadDef => {
  const id = `${type
    .split(/[._]/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join('')}EventV1`;
  return {
    type,
    current: { version: 1, schema: named(id, schema.clone(), `Payload of \`${type}\` events, version 1`) },
  };
};

const TaskChange = loose({
  task: Task,
  fields: z.array(z.string()).optional(),
  reverted: z.boolean().optional(),
});
const ProjectStatusChange = loose({ from: z.string(), to: z.string() });
const NamedSecret = loose({ name: z.string() });
const MilestoneFlip = loose({
  id: Ulid,
  key: z.string(),
  progress: loose({ total: z.number(), done: z.number(), cancelled: z.number(), open: z.number() }),
});
const RepoMerge = loose({
  repo: z.string(),
  branch: z.string(),
  base: z.string(),
  result: loose({ status: z.string() }),
  task: z.string().optional(),
});
const GitLinkChange = loose({
  link_id: Ulid,
  repo: z.string(),
  kind: z.string(),
  number: z.number().int(),
  url: z.string(),
  task_ids: z.array(Ulid),
  sha: z.string().nullable().optional(),
});
const TokenMeta = loose({ id: Ulid, name: z.string(), scope: z.string() });

/** Payload schemas of every event type the master emits. */
export const EVENT_PAYLOADS = new EventPayloadRegistry()
  .define(v1('task.created', TaskChange))
  .define(v1('task.updated', TaskChange))
  // A dev run's review merged the task's commits into their merge branches (task VM-1603, per-task merge).
  .define(
    v1(
      'task.merged',
      loose({
        task_id: Ulid,
        key: z.string(),
        run_id: Ulid,
        repos: z.array(
          loose({
            repo: z.string(),
            base: z.string(),
            status: z.string(),
            sha: z.string().nullable(),
            /** New merge branch tip, distinct from the reviewed sha (VM-1998). */
            merge_sha: z.string().nullable().optional(),
            paths: z.array(z.string()),
          }),
        ),
        /** Milliseconds from the review's merge request to its result, queue wait included (VM-1605). */
        waited_ms: z.int().optional(),
      }),
    ),
  )
  // A dev run's per-task merge conflicted with `merge_to` (task VM-1605): the run resolves it and reviews again.
  .define(
    v1(
      'task.merge_conflict',
      loose({
        task_id: Ulid,
        key: z.string(),
        run_id: Ulid,
        repo: z.string(),
        base: z.string(),
        files: z.array(z.string()),
      }),
    ),
  )
  .define(v1('task.deleted', loose({ id: Ulid, key: z.string() })))
  /** A note appended to a task (task VM-879): the task's id and key and the note. */
  .define(
    v1(
      'task.note',
      loose({
        task: loose({ id: Ulid, key: z.string() }),
        note: loose({ id: Ulid, actor: z.string(), run_id: Ulid.nullable(), text: z.string() }),
      }),
    ),
  )
  /** A task given back by a run (task VM-885): in_progress → ready, with the run's note. */
  .define(v1('task.released', loose({ task: Task, note: z.string() })))
  .define(v1('inbox.created', InboxItem))
  .define(v1('inbox.resolved', InboxItem))
  .define(v1('inbox.answered', InboxItem))
  /** A deferred follow-up fired (task VM-887): the follow-up, its task and why. */
  .define(
    v1(
      'followup.fired',
      loose({
        followup: loose({ id: Ulid, task_id: Ulid }),
        task: loose({ id: Ulid, key: z.string() }).nullable(),
        note: z.string(),
      }),
    ),
  )
  /** A deferred follow-up that can no longer be acted on was cancelled (VM-1792/1793): the follow-up, its task, why. */
  .define(
    v1(
      'followup.cancelled',
      loose({
        followup: loose({ id: Ulid, task_id: Ulid }),
        task: loose({ id: Ulid, key: z.string() }).nullable(),
        note: z.string(),
      }),
    ),
  )
  /** A failure diagnosis (task VM-1022): opened (sent to a controller or held for the owner), or its outcome recorded. */
  .define(
    v1(
      'diagnosis.opened',
      loose({ diagnosis: loose({ id: Ulid, kind: z.string(), status: z.string(), title: z.string() }) }),
    ),
  )
  .define(
    v1(
      'diagnosis.done',
      loose({ diagnosis: loose({ id: Ulid, kind: z.string(), outcome: z.string().nullable(), title: z.string() }) }),
    ),
  )
  /** A notice (task VM-882): the item. */
  .define(v1('notice.created', InboxItem))
  .define(
    v1('inbox.message', loose({ id: Ulid, message: loose({ by: z.string(), text: z.string(), at: z.string() }) })),
  )
  .define(v1('inbox.discuss', loose({ id: Ulid })))
  /** A bulk action (task VM-933): per-item outcomes; each applied item also has its own event. */
  .define(v1('inbox.bulk', loose({ action: z.string(), items: z.array(loose({ id: Ulid, outcome: z.string() })) })))
  /** An item's context changed by the master (task VM-276: an owner check's build section). */
  .define(v1('inbox.updated', InboxItem))
  .define(v1('memory.created', Memory))
  .define(v1('memory.updated', loose({ memory: Memory, fields: z.array(z.string()) })))
  .define(v1('memory.deleted', loose({ id: Ulid, kind: z.string() })))
  /** Retention or a prune deleted entries (VM-1926): counts by kind, the first 200 ids and titles. */
  .define(
    v1(
      'memory.pruned',
      loose({
        count: z.number(),
        reason: z.string(),
        kinds: z.record(z.string(), z.number()),
        entries: z.array(loose({ id: Ulid, kind: z.string(), title: z.string() })),
      }),
    ),
  )
  .define(
    v1(
      'memory.exported',
      loose({ files: z.array(z.string()), changed: z.array(z.string()), commit: z.string().nullable() }),
    ),
  )
  .define(
    v1(
      'prompt.changed',
      loose({
        prompt: Prompt,
        version: z.number(),
        author: z.string(),
        reverted_from: z.number().optional(),
        /** The project prompt was deleted (task VM-151); `prompt.versions` archives its history. */
        deleted: z.boolean().optional(),
      }),
    ),
  )
  .define(
    v1(
      'project.created',
      loose({
        slug: z.string(),
        key_prefix: z.string(),
        repos: z.array(z.string()),
        provisioned: z.array(z.string()),
        template: z.string().nullable().optional(),
        kind: z.string().optional(),
      }),
    ),
  )
  .define(
    v1(
      'project.updated',
      loose({
        fields: z.array(z.string()),
        from: z.string().optional(),
        to: z.string().optional(),
        reverted: z.boolean().optional(),
      }),
    ),
  )
  .define(v1('project.paused', ProjectStatusChange))
  .define(v1('project.resumed', ProjectStatusChange))
  .define(v1('project.archived', ProjectStatusChange))
  .define(v1('project.done', ProjectStatusChange))
  // Workshop → product (SPEC §17.34, task 328).
  .define(v1('project.promoted', ProjectStatusChange))
  // Workshop sleep (task 441).
  .define(v1('project.dormant', loose({ since: z.string(), idle_days: z.number(), last_activity: z.string() })))
  .define(v1('project.woke', loose({ dormant_since: z.string() })))
  // Delete project with a trash (decision 65, task 452).
  .define(v1('project.deleted', loose({ from: z.string(), purge_at: z.string(), keep_repos: z.array(z.string()) })))
  .define(v1('project.restored', loose({ to: z.string() })))
  // Project export / import (SPEC §17.16, task VM-23).
  .define(v1('project.exported', loose({ counts: z.record(z.string(), z.number()), secrets: z.number() })))
  .define(
    v1(
      'project.imported',
      loose({ from: z.string(), source_version: z.string(), counts: z.record(z.string(), z.number()) }),
    ),
  )
  .define(
    v1(
      'project.purged',
      loose({ slug: z.string(), repos_deleted: z.array(z.string()), removed: z.record(z.string(), z.number()) }),
    ),
  )
  // Stall detection (task 49): cooldown end, the blocked inbox item and the runs without progress.
  .define(v1('project.stalled', loose({ until: z.string(), item_id: Ulid.nullable(), runs: z.array(Ulid) })))
  // Setup failure hold (task VM-49): the loop holds after identical setup failures in a row.
  .define(v1('project.setup_held', loose({ reason: z.string(), item_id: Ulid.nullable(), runs: z.array(Ulid) })))
  // Budget limits (task 55): a run stopped at budget.per_run_usd, or a daily budget (project / global cap) reached.
  .define(
    v1(
      'budget.exceeded',
      loose({
        scope: z.enum(['run', 'project', 'global']),
        spent_usd: z.number(),
        limit_usd: z.number(),
        until: z.string().optional(),
        run_id: Ulid.optional(),
        item_id: Ulid.nullable(),
      }),
    ),
  )
  // Parallel lanes (SPEC §17.35, task 474).
  .define(v1('lane.opened', loose({ lane: Lane })))
  .define(v1('lane.updated', loose({ id: Ulid, key: z.string(), fields: z.array(z.string()) })))
  .define(v1('lane.closed', loose({ id: Ulid, key: z.string(), reason: z.string(), auto: z.boolean() })))
  .define(v1('lane.paused', loose({ id: Ulid, key: z.string(), reason: z.string(), task_id: Ulid.nullable() })))
  .define(v1('lane.resumed', loose({ id: Ulid, key: z.string() })))
  .define(v1('milestone.created', loose({ milestone: Milestone })))
  .define(v1('milestone.checked', loose({ id: Ulid, passed: z.boolean(), note: z.string().nullable() })))
  .define(v1('milestone.done', MilestoneFlip))
  .define(v1('milestone.reopened', MilestoneFlip))
  .define(v1('milestone.updated', loose({ id: Ulid, fields: z.array(z.string()), reverted: z.boolean().optional() })))
  .define(v1('milestone.deleted', loose({ id: Ulid })))
  .define(
    v1(
      'config.changed',
      loose({
        reverted: z.boolean().optional(),
        layer: z.enum(['global', 'project']).optional(),
        paths: z.array(z.string()).optional(),
      }),
    ),
  )
  // A stored layer rewritten at master start: its retired settings in their current form (VM-1601).
  .define(
    v1(
      'config.migrated',
      loose({
        layer: z.enum(['global', 'project']),
        paths: z.array(z.string()),
        changes: z.array(loose({ key: z.string(), use: z.string().nullable(), note: z.string() })),
        notice_id: Ulid,
      }),
    ),
  )
  // Who changed which role's permissions, with expiries and the dangerous grants (task VM-900).
  .define(
    v1(
      'permissions.changed',
      loose({
        layer: z.enum(['global', 'project']),
        changes: z.array(loose({ role: z.string(), key: z.string() })),
        danger: z.boolean(),
      }),
    ),
  )
  // Permission keys whose expiry passed, removed by the sweep (task VM-900).
  .define(v1('permissions.expired', loose({ layer: z.enum(['global', 'project']), keys: z.array(z.string()) })))
  // An owner-only call or action a controller made under the allow_all preset (task VM-290): the audit trail.
  .define(
    v1(
      'controller.allow_all',
      loose({
        switch: z.literal('allow_all'),
        what: z.string(),
        operation: z.string().optional(),
        target_project: Ulid.optional(),
      }),
    ),
  )
  // A call of the global controller while danger mode is on (task VM-472): every write and owner-only call, audited.
  .define(
    v1(
      'controller.danger',
      loose({
        danger: z.literal(true),
        what: z.string(),
        operation: z.string().optional(),
        method: z.string().optional(),
        path: z.string().optional(),
        owner_only: z.boolean().optional(),
        status: z.number().int().optional(),
        target_project: Ulid.optional(),
      }),
    ),
  )
  // Database maintenance (task VM-461): a copy, a repair, a scan or a SQL statement — what and by whom; never values.
  .define(
    v1(
      'db.maintenance',
      loose({
        action: z.enum(['backup', 'migrations', 'node_status', 'scan_secrets', 'sql_read', 'sql_write']),
        what: z.string(),
        backup: z.string().optional(),
      }),
    ),
  )
  // Full machine access (decision 67, task VM-36): the project mode turned on/off, a node allowed it or not.
  .define(v1('project.full_access', loose({ on: z.boolean(), layer: z.enum(['global', 'project']) })))
  .define(v1('node.full_access', loose({ allowed: z.boolean() })))
  .define(v1('secret.put', NamedSecret))
  .define(v1('secret.deleted', NamedSecret))
  .define(v1('secret.renamed', loose({ from: z.string(), name: z.string(), used_by: z.array(z.string()) })))
  // Vault moved between masters (VM-1481): names only, never values or the passphrase.
  .define(v1('secret.exported', loose({ names: z.array(z.string()), count: z.number().int() })))
  .define(
    v1(
      'secret.imported',
      loose({ created: z.array(z.string()), replaced: z.array(z.string()), skipped: z.array(z.string()) }),
    ),
  )
  .define(v1('run.queued', loose({ run: Run })))
  // A step of the run's system log (task VM-54), for live views.
  .define(v1('run.log', loose({ run_id: z.string(), entry: RunLogEntry })))
  // What went into a run's prompt (task 46): sections in order with token estimates and the included ids.
  .define(
    v1(
      'run.context',
      loose({
        tokens: z.number().int(),
        prompt_hash: z.string(),
        sections: z.array(
          loose({
            name: z.string(),
            tokens: z.number().int(),
            ids: z.array(z.string()),
            truncated: z.boolean().optional(),
          }),
        ),
        dropped: z.array(z.string()),
      }),
    ),
  )
  // Post-run merge per repo (task 52): result {status: fast_forward|merged|up_to_date|conflict|missing|error, …};
  // run.merged with status branch_deleted = a conflicting branch merge_to now contains was deleted (task 300).
  // Manual control of a running run (task 184): the action and the node's control state after it.
  .define(v1('run.control', loose({ action: RunControlAction, state: RunControlState })))
  // A lost run's work saved by its restarted node (task VM-155): what was pushed, what could not be saved.
  .define(
    v1(
      'run.salvaged',
      loose({
        pushed: z.array(
          loose({
            repo: z.string(),
            branch: z.string(),
            commits: z.array(loose({ sha: z.string(), message: z.string() })),
          }),
        ),
        errors: z.array(z.string()),
        kept: z.boolean().optional(),
      }),
    ),
  )
  // Push on demand (task VM-154): the node pushed the run's branch now; per-repo results.
  .define(v1('run.pushed', loose({ repos: z.array(RunPushRepoResult) })))
  // An agent pushed its run branch through the master's git proxy (task VM-806): checked, then sent upstream or refused.
  .define(
    v1(
      'run.agent_push',
      loose({
        run_id: z.string(),
        project: z.string(),
        repo: z.string(),
        updates: z.array(loose({ ref: z.string(), old: z.string(), new: z.string() })),
        bytes: z.number(),
        result: z.enum(['ok', 'refused', 'upstream_error']),
        reason: z.string().optional(),
      }),
    ),
  )
  // The owner's host root setup ran as root on the run's node (task VM-35): its version and how it ended.
  // The session's other repos were fetched before it started (task VM-772): heads before/after, new commits.
  .define(
    v1(
      'run.repos_fetched',
      loose({
        workshop: z.boolean(),
        repos: z.array(
          loose({
            repo: z.string(),
            branch: z.string(),
            before: z.string().nullable(),
            after: z.string().nullable(),
            new_commits: z.number().int().nullable(),
          }),
        ),
      }),
    ),
  )
  .define(v1('run.root_setup', loose({ sha256: z.string(), ok: z.boolean(), exit_code: z.number().int().nullable() })))
  // A run with full machine access was sent to its node (task VM-36): runtime, root or sudo.
  .define(v1('run.full_access', loose({ runtime: z.string(), as_root: z.boolean(), sudo: z.boolean() })))
  // A steer message into the running session (task 316).
  .define(v1('run.steer', loose({ text: z.string() })))
  // A test run wrote its summary while review tasks still waited for it (task VM-511): one nudge to continue.
  .define(
    v1(
      'run.continue_nudge',
      loose({ waiting: z.number().int(), settled: z.number().int(), max_tasks: z.number().int() }),
    ),
  )
  // Delivery of a message to an interactive session (task VM-172): reached the session, never will, or was edited.
  .define(
    v1(
      'run.input.delivered',
      loose({
        input_id: z.string(),
        delivered_at: z.string(),
        together: z.number().int(),
        group: z.string().optional(),
      }),
    ),
  )
  .define(v1('run.input.dropped', loose({ input_id: z.string(), dropped_at: z.string(), reason: z.string() })))
  .define(v1('run.input.updated', loose({ input_id: z.string(), text: z.string() })))
  // The wake-up it was sent with failed before the agent started (VM-2477): it waits again.
  .define(v1('run.input.requeued', loose({ input_id: z.string(), via: z.string().optional() })))
  .define(v1('run.input.superseded', loose({ input_id: z.string(), by: z.string(), stopped: z.boolean() })))
  .define(v1('run.turn_stopped', loose({ stopped_at: z.string(), mode: z.string() })))
  // A parallel test session became its pass's gate session (task VM-657): the previous one ended without succeeding.
  .define(v1('run.test_role', loose({ test_role: z.string(), from_run: z.string() })))
  // Messages held for a controller at its usage limit changed (task VM-645): how many wait, and until when.
  .define(
    v1(
      'controller.pending',
      loose({ count: z.number().int(), limited_until: z.string().nullable(), delivered: z.number().int().optional() }),
    ),
  )
  // A controller session ended for a fresh one (task 78): why, and its approximate context size then.
  // The owner took over a run / released it (task 81).
  .define(v1('run.takeover', loose({ taken: z.boolean() })))
  .define(v1('run.released', loose({ taken: z.boolean() })))
  .define(v1('run.refreshed', loose({ reason: z.string(), context_tokens: z.number().int() })))
  /** A pipeline agent step's run gave its verdict (task VM-1190). */
  /** A run used one of its narrow rights (VM-3161): which, on what and why; `counted: false` = it started nothing. */
  .define(
    v1(
      'run.right_used',
      loose({
        run_id: Ulid,
        capability: z.string(),
        target: z.string(),
        reason: z.string(),
        counted: z.boolean(),
      }),
    ),
  )
  .define(v1('run.verdict', loose({ result: z.enum(['pass', 'fail']), pipeline_run_id: z.string(), step: z.string() })))
  /** A resume found no conversation; the message went to a fresh session, or that start failed (task VM-252). */
  .define(v1('run.resume_lost', loose({ mode: z.string() })))
  .define(v1('run.merged', RepoMerge))
  // Once per run/terminal after its post-run merges, when at least one repo got new commits (VM-27).
  .define(
    v1(
      'run.integrated',
      loose({
        mode: z.string(),
        repos: z.array(
          loose({
            repo: z.string(),
            base: z.string(),
            branch: z.string().optional(),
            status: z.string(),
            sha: z.string().optional(),
          }),
        ),
        terminal_id: z.string().optional(),
      }),
    ),
  )
  .define(v1('run.merge_conflict', RepoMerge))
  // Integration `pull_request` (SPEC §17.13, task VM-21): the run's branch went to a pull request, not to merge_to.
  .define(v1('run.pr_opened', RepoMerge))
  // A new comment or review on a pull request VibeMachine opened, or on a synced issue: a task note (VM-21).
  .define(
    v1(
      'git.comment',
      loose({
        link_id: Ulid,
        repo: z.string(),
        kind: z.string(),
        number: z.number().int(),
        url: z.string(),
        author: z.string(),
        body: z.string(),
        path: z.string().nullable(),
        review_state: z.string().nullable(),
        task_ids: z.array(Ulid),
      }),
    ),
  )
  // A pull request VibeMachine opened was merged (its tasks are done) or closed without a merge (VM-21);
  // a closed one that was opened again is followed again (VM-2317).
  .define(v1('git.pr_merged', GitLinkChange))
  .define(v1('git.pr_closed', GitLinkChange))
  .define(v1('git.pr_reopened', GitLinkChange))
  // A CI check failed on a pull request's branch (note on its tasks) or a merge branch (a bug task; VM-14 webhooks,
  // VM-1356 polling).
  .define(
    v1(
      'git.ci_failed',
      loose({
        repo: z.string(),
        branch: z.string(),
        sha: z.string(),
        context: z.string(),
        url: z.string().nullable(),
        task_ids: z.array(Ulid),
      }),
    ),
  )
  // A CI workflow run completed (VM-1421, GitHub Actions; webhook or polled): what `ci:` follow-ups wait for.
  .define(
    v1(
      'git.workflow_run',
      loose({
        /** Only events with an explicit positive verdict may start work (VM-2016). */
        trusted: z.literal(true).optional(),
        repo_id: Ulid,
        repo: z.string(),
        workflow: z.string(),
        /** The workflow's file name (`nightly.yml`, VM-1710), when the host said. */
        workflow_file: z.string().optional(),
        branch: z.string(),
        sha: z.string(),
        conclusion: z.string(),
        url: z.string(),
        completed_at: z.string(),
        failed_jobs: z.array(z.string()),
        host_run_id: z.string(),
        /** The run's attempt (VM-2469: a rerun keeps the run's id), when the host said. */
        attempt: z.number().optional(),
        source: z.enum(['webhook', 'poll']),
      }),
    ),
  )
  // A check passes again on a merge branch: the provider sync closed its CI task (VM-1356, polling).
  .define(
    v1(
      'git.ci_passed',
      loose({
        repo: z.string(),
        branch: z.string(),
        sha: z.string(),
        context: z.string(),
        url: z.string().nullable(),
        task_ids: z.array(Ulid),
      }),
    ),
  )
  // Issue sync (VM-21): an issue became a task, closed its task, or the task closed the issue.
  .define(v1('git.issue_synced', GitLinkChange.extend({ action: z.string(), task_id: Ulid.optional() })))
  // A lane run changed paths outside its lane (SPEC §17.35, task 475).
  .define(
    v1(
      'run.lane_warning',
      loose({ lane_id: Ulid, lane: z.string(), owned_paths: z.array(z.string()), outside: z.array(z.string()) }),
    ),
  )
  // A side run changed paths outside its mode's write_paths and was refused (VM-112, SPEC §6.2.1).
  .define(
    v1(
      'run.path_guard',
      loose({
        mode: z.string(),
        /** The rules applied (VM-1839): research or design (a dev run's kind of work). */
        kind: z.string().optional(),
        write_paths: z.array(z.string()),
        outside: z.array(z.string()),
        unlisted: z.array(z.string()),
      }),
    ),
  )
  .define(v1('run.merge_failed', RepoMerge))
  /** A run's branch held for the owner's review: the run worked on untrusted input (task VM-856). */
  .define(v1('run.merge_held', RepoMerge))
  .define(
    v1(
      'run.pre_gate',
      loose({
        hold: z.string(),
        result: z.enum(['passed', 'failed']),
        tests: loose({ passed: z.number().int(), failed: z.number().int() }).optional(),
        failures: z.array(loose({ test: z.string() })),
        by: z.string(),
      }),
    ),
  )
  .define(v1('account.created', loose({ account: Account })))
  .define(v1('account.updated', loose({ account: Account, fields: z.array(z.string()) })))
  .define(v1('account.deleted', loose({ id: Ulid, name: z.string() })))
  .define(
    v1(
      'account.state',
      loose({ account: Account, previous: AccountState, reason: z.string().nullable(), run_id: Ulid.optional() }),
    ),
  )
  .define(v1('auth.password_reset', loose({ sessions_signed_out: z.number().int(), initial: z.boolean() })))
  .define(v1('token.created', TokenMeta))
  .define(v1('token.revoked', TokenMeta))
  .define(v1('token.renamed', TokenMeta.extend({ from: z.string() })))
  // Owner preferences changed (task 539): other devices refetch `GET /preferences`.
  .define(
    v1(
      'preferences.changed',
      loose({ pinned_projects: z.array(Ulid), ui_mode: z.enum(['simple', 'expert']).optional() }),
    ),
  )
  .define(
    v1(
      'run.ended',
      loose({
        run: Run.nullable(),
        reason: z.string(),
        guard: z.string().optional(),
        limit: z.number().optional(),
        counts: z.record(z.string(), z.number()).optional(),
      }),
    ),
  )
  .define(v1('repo.created', loose({ repo: Repo, provisioned: z.boolean() })))
  .define(
    v1(
      'repo.settings_changed',
      loose({
        repo_id: z.string(),
        repo: z.string(),
        changes: z.array(
          z.object({
            setting: z.string(),
            /** The variable, secret or ruleset. */
            name: z.string().nullable().optional(),
            outcome: z.enum(['applied', 'failed']),
            from: RepoSettingValue.nullable(),
            to: RepoSettingValue.nullable(),
          }),
        ),
      }),
    ),
  )
  .define(v1('repo.updated', loose({ repo: Repo, fields: z.array(z.string()) })))
  .define(v1('repo.deleted', loose({ id: Ulid, name: z.string(), remote: z.string() })))
  // Polling of generic remotes (task 334): a branch moved, appeared (`before` null) or vanished (`after` null) outside
  // VibeMachine.
  .define(v1('known_host.pinned', loose({ host: z.string(), fingerprints: z.array(z.string()) })))
  .define(
    v1('known_host.changed', loose({ host: z.string(), pinned: z.array(z.string()), offered: z.array(z.string()) })),
  )
  .define(
    v1(
      'repo.mirrored',
      loose({ repo_id: Ulid, repo: z.string(), mirror: z.string(), branch: z.string(), sha: z.string() }),
    ),
  )
  // A diverged mirror branch overwritten with the source's (task VM-1561): what it dropped.
  .define(
    v1(
      'repo.mirror_reset',
      loose({
        repo_id: Ulid,
        repo: z.string(),
        mirror: z.string(),
        branch: z.string(),
        sha: z.string(),
        from: z.string(),
        dropped_count: z.number(),
        dropped: z.array(loose({ sha: z.string(), subject: z.string() })),
      }),
    ),
  )
  .define(
    v1(
      'repo.pushed',
      loose({
        repo_id: Ulid,
        repo: z.string(),
        branch: z.string(),
        before: z.string().nullable(),
        after: z.string().nullable(),
      }),
    ),
  )
  .define(v1('job.created', loose({ job: Job })))
  .define(
    v1(
      'job.updated',
      loose({
        job: Job,
        change: z.enum(['started', 'progress', 'retry_scheduled', 'cancel_requested', 'requeued', 'deferred']),
      }),
    ),
  )
  .define(v1('job.finished', loose({ job: Job })));
