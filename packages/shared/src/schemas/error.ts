import { z } from 'zod';
import { named } from './registry.js';

/** Well-known error codes. `code` is an open string so new codes stay compatible. */
export const ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  /** Stale `If-Match`/`expected_version`; `details.current` is the current entity (SPEC §17.1). */
  'version_conflict',
  'invalid_transition',
  /** `Idempotency-Key` reused with a different request (422, SPEC §17.2). */
  'idempotency_mismatch',
  /**
   * A replay of an `Idempotency-Key` whose first response carried a secret (409, task VM-325): such responses are not
   * stored. The first request succeeded; create a new token (and revoke the extra one if the first answer shows up).
   */
  'idempotent_secret',
  'rate_limited',
  /** A run exceeded a runaway guard (429, SPEC §17.19); the run is stopped. */
  'guard_exceeded',
  'internal',
  'unavailable',
  /**
   * A controller's destructive call needs the owner's confirmation (409, SPEC §10, task 147): `details.inbox_item_id`
   * is the approval item; repeat the call with `X-Vibem-Confirm: <id>` once the owner approved it.
   */
  'confirmation_required',
  /** The confirmation is still open (409), was rejected (403), used or expired (409), or names another call (409). */
  'confirmation_pending',
  'confirmation_rejected',
  'confirmation_invalid',
  /**
   * A dev run asked for a task that is not its own after the dev phase of `workflow.mode` direct reached
   * `cycle.max_hours` (409, tasks VM-1606, VM-1786): `details {hours, max_hours}`; finish the current task, hand it
   * over and end the run.
   */
  'cycle_full',
  /**
   * A dev run whose last reported context exceeds 60 % of its window asked for a task that is not its own (409, task
   * VM-1607): `details {context_tokens, context_window, share}`; finish the current task, hand it over, end the run.
   */
  'context_full',
  /**
   * A dev run asked for a task that is not its own while `workflow.max_review_tasks` tasks wait in review (409, tasks
   * VM-88, VM-2126; every `workflow.mode`): `details {review, limit}`; finish the current task, hand it over and end the
   * run — test runs verify the queue first.
   */
  'review_queue_full',
  /**
   * A work run with less than `modes.<mode>.min_minutes_for_new_task` left asked for a task it has not claimed (409,
   * task VM-84): `details {minutes_left, threshold}`; finish and hand over the tasks it has, then end the run.
   */
  'too_late_in_run',
  /**
   * A work run past its context warning (`context_limits.<mode>.warn`, 409, VM-1679) asked for a task it has not
   * claimed: `details {context_tokens, threshold}`; finish and hand over the tasks it has, then end the run.
   */
  'context_limit',
  /**
   * A run asked to "Finish and stop" (VM-1713) asked for a task it has not claimed (409): `details {requested_by,
   * task_key}`; finish the current task, hand it over, write the run summary and end the run.
   */
  'finish_requested',
  /** A run of a paused project asked for a task it has not claimed (409, task VM-95): finish and end the run. */
  'project_paused',
  /**
   * A run start of a project whose secrets or git provider are missing on this master (409, task VM-1517): the
   * message names each and where it is used; add them and runs start again.
   */
  'needs_secrets',
  /**
   * A run start of a project that needs an outside service (git server, registry, package source) which does not answer
   * (409, task VM-3123): the message names it. Runs start again by themselves once it is back; the owner may `force`.
   */
  'service_unavailable',
  /**
   * A parent task with open subtasks was asked to start (runs), review, verify or complete (409, task VM-108):
   * `details {action, subtasks[{id, key, status}]}`; it completes on its own when its subtasks are finished.
   */
  'open_subtasks',
  /**
   * A test run verified a UI task without a screenshot of the run linked to it (409, task VM-161): `details {task, ui}`
   * (`ui` = why it is a UI task); check it in a browser and attach one, or verify with `no_browser` and a reason.
   */
  'browser_check_missing',
  /**
   * A test run verified a task with extra verification checks (409, task VM-1746) whose handoff does not report each
   * one: `details {task, missing[]}`. Report every check in the handoff (done, or not possible and why) first.
   */
  'verification_unreported',
  /**
   * A dev run's review with `integrate` (409, task VM-1603): a named commit does not merge cleanly into its merge
   * branch. `details {repo, files, conflicts[{repo, files}], integration[]}`; the task stays in progress: merge the
   * merge branch into the run branch, resolve, test, commit, push and review again (merged repos are kept).
   */
  'merge_conflict',
  /**
   * The per-task merge of a review is still queued behind the project's other merges (503, task VM-1603): review
   * again in a minute; what merged meanwhile is kept and answers `up_to_date`.
   */
  'merge_pending',
  /**
   * A run created a task that duplicates an open task of the project (409, task VM-1021): `details {duplicate_of,
   * task_id, candidates[{id, key, title, status, score, exact}]}`; work on (or hand over to) that task instead.
   */
  'duplicate_task',
  /**
   * The owner or a controller created a task like an open one (409, task VM-1021): `details {candidates[…]}` as above;
   * repeat with `allow_duplicate: true` (CLI `--allow-duplicate`) to create it anyway.
   */
  'possible_duplicate',
  /**
   * A run or controller filed a bug/test task naming the same test as an open, in-review or recently done task (409,
   * task VM-1898): `details {candidates[…]}`; note the existing task or repeat with `not_duplicate: true`.
   */
  'similar_tasks',
  /** Run limits saved in a config patch that no online node fits (422, task VM-117); `?force=1` saves with a warning. */
  'no_node_fits',
  /**
   * `POST /accounts {check: true}` (422, VM-2189): the provider refused the API key (`key_refused`) or its model list
   * could not be read (`key_unchecked`); nothing was created. Send again without `check` to add it anyway.
   */
  'key_refused',
  'key_unchecked',
  /**
   * A run or controller asked the owner (inbox item, owner check) to answer an inbox item that is no longer open (409,
   * task VM-1074): `details {item, status, answer}`; use that answer and ask only what is still open.
   */
  'already_answered',
  /**
   * A run or the system moved an untrusted task (external content, task VM-844) to ready or started it before the owner
   * or a controller approved it (403): `details {task_id, external_url}`; the owner or a controller moving it on
   * approves it.
   */
  'untrusted_needs_approval',
  /**
   * A run acted on a task another active run holds (409, task VM-1772): start, review, release or handoff of work
   * another run started, verify or reject of a review task another test run took. `details {reason, run_id, mode,
   * action, status}`; leave the task and take the next one with `vibem next`.
   */
  'taken_by_run',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** API error format (API.md): `{error: {code, message, details?}}` with HTTP 4xx/5xx. */
export const ApiErrorBody = named(
  'ApiErrorBody',
  z.object({
    error: z.object({
      code: z.string().min(1),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  }),
  'Error response (API.md)',
);
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;

/** Builds an error body. */
export function errorBody(code: ErrorCode | (string & {}), message: string, details?: unknown): ApiErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}
