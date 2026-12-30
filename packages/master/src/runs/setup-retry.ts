/**
 * Automatic retries of setup failures (task VM-1744, SPEC §6.4). A task run that fails before its agent started
 * (`started_at` null: clone, image pull, dispatch) with a transient cause — a clone that stalled or was cut, a git or
 * registry 5xx, a network timeout, a clone container stopped from outside — is not ended: the same run goes back to
 * `queued` and is dispatched again after a backoff (1, 5, 15 minutes). Its tasks stay with it, so no attempt is
 * counted. At most {@link SETUP_RETRY_MAX} retries per run, and per project and cause at most that many in an hour;
 * then the run fails as before (one failed run, one diagnosis, the setup hold). A cause that cannot be transient
 * (repository not found, authentication, a missing secret, an invalid config or Dockerfile) fails at once.
 */
import type { Run } from '@vibem/shared';
import { setupErrorKey } from './setup-hold.js';

/** Run modes whose setup failures are retried (task runs; controllers and chats are started by a message). */
export const SETUP_RETRY_MODES: ReadonlySet<string> = new Set(['dev', 'test', 'merge', 'research', 'design']);
/** Minutes before each retry: the first after 1 minute, then 5, then 15. */
export const SETUP_RETRY_BACKOFF_MIN: readonly number[] = [1, 5, 15];
/** Retries per run, and per project and cause within {@link SETUP_RETRY_WINDOW_MS}. */
export const SETUP_RETRY_MAX = SETUP_RETRY_BACKOFF_MIN.length;
export const SETUP_RETRY_WINDOW_MS = 60 * 60_000;
/** The event of each retry: `{attempt, max, cause, key, retry_at, node_id}`. */
export const SETUP_RETRY_EVENT = 'run.setup_retry';

/** Causes that cannot get better by waiting: checked first, they fail the run at once. */
const PERMANENT =
  /repository not found|not found in upstream|authentication failed|could not read username|invalid username or password|permission denied|access denied|forbidden|bad credentials|no such (?:file|directory|repo)|has no remote|missing secret|unknown (?:secret|account)|needs secrets|invalid (?:config|configuration|reference|dockerfile)|dockerfile|syntax error|manifest unknown|no matching manifest|unsupported/i;

/** Causes that usually go away: upstream cuts and stalls, 5xx, timeouts, resets, a container stopped from outside. */
const TRANSIENT =
  /stalled|no progress for|timed out|timeout|etimedout|econnreset|econnrefused|eai_again|epipe|socket hang up|rpc failed|http 5\d\d|returned error: 5\d\d|\b50[234]\b|early eof|unexpected disconnect|remote end hung up|connection (?:reset|refused|closed|timed out)|tls handshake|temporary failure|network is unreachable|i\/o timeout|too many requests|toomanyrequests|\b429\b|exited with 1(?:37|43)\b|stopped from outside the clone step|not connected|disconnected|unreachable/i;

/** Failed connections in git's, curl's and Docker's words, and git's own reading of a proxy without an upstream answer. */
const NO_ANSWER =
  /could not read (?:username|password)|(?:could not|couldn't|failed to|unable to) connect|could not resolve host|no such host|empty reply|context deadline exceeded/i;

/** Whether a setup failure's reason is worth another try. */
export function isTransientSetupFailure(reason: string | null | undefined): boolean {
  const text = reason ?? '';
  if (!text.trim() || PERMANENT.test(text)) return false;
  return TRANSIENT.test(text);
}

/**
 * Whether a setup error may come from an outside service that does not answer (task VM-3123): a transient cause, or
 * what git says when the master's proxy got no answer to pass on ("could not read Username"), whatever else the text
 * names. {@link ServiceOutages} asks the service itself.
 */
export function looksLikeOutage(reason: string | null | undefined): boolean {
  return TRANSIENT.test(reason ?? '') || NO_ANSWER.test(reason ?? '');
}

/** One retry of a run, kept on `Run.stamps.setup_retry.attempts`. */
export interface SetupRetryAttempt {
  /** When the setup failed. */
  at: string;
  /** The node's error (cut to 500 characters). */
  reason: string;
  node_id: string | null;
  /** When the run is dispatched again. */
  retry_at: string;
}

export type SetupRetryPlan =
  { retry: true; attempt: number; retryAt: string; key: string } | { retry: false; why: string; attempts: number };

/**
 * Whether a run that just failed in setup with `reason` is retried, and when. `recentRetries` are the times of the
 * project's earlier retries with the same cause key (any run), for the per-hour cap.
 */
export function planSetupRetry(
  run: Pick<Run, 'mode' | 'started_at' | 'stamps'>,
  reason: string,
  recentRetries: readonly string[],
  now: number,
  /** A service the error points at is being checked (VM-3123): one retry, also for what reads like a refused login. */
  outageSuspected = false,
): SetupRetryPlan {
  const attempts = run.stamps?.setup_retry?.attempts.length ?? 0;
  if (!SETUP_RETRY_MODES.has(run.mode) || run.started_at) return { retry: false, why: 'not a setup failure', attempts };
  if (!isTransientSetupFailure(reason) && !(outageSuspected && attempts === 0))
    return { retry: false, why: 'the cause is not transient', attempts };
  if (attempts >= SETUP_RETRY_MAX) return { retry: false, why: `${attempts} automatic retries used`, attempts };
  const inWindow = recentRetries.filter((at) => now - Date.parse(at) < SETUP_RETRY_WINDOW_MS).length;
  if (inWindow >= SETUP_RETRY_MAX) {
    return { retry: false, why: `${inWindow} retries of this cause in the project within the hour`, attempts };
  }
  const minutes = SETUP_RETRY_BACKOFF_MIN[attempts]!;
  return {
    retry: true,
    attempt: attempts + 1,
    retryAt: new Date(now + minutes * 60_000).toISOString(),
    key: setupErrorKey(reason),
  };
}

/** `setup failed, retry 2 of 3 at 14:05 UTC: <reason>` — the queued run's reason while it waits. */
export function setupRetryReason(attempt: number, retryAt: string, reason: string): string {
  return `setup failed, retry ${attempt} of ${SETUP_RETRY_MAX} at ${retryAt.slice(11, 16)} UTC: ${reason}`;
}

/** The reason of a run stopped because a service it needs does not answer (VM-3123): the service first, the error last. */
export function outageReason(message: string, error: string): string {
  return `${message}. The run stopped before its agent started${error ? ` (${error.slice(0, 300)})` : ''}`;
}

/** The reason of a run that fails after its retries: the error, and how many retries it had. */
export function afterRetriesReason(reason: string, attempts: number): string {
  if (attempts === 0) return reason;
  return `${reason} (after ${attempts} automatic ${attempts === 1 ? 'retry' : 'retries'})`;
}
