// Waits outlast a master that is away (task VM-2381): a restart or an update takes it off the network for some seconds,
// and a command whose job is to wait must not end on that with an exit code that means "rejected" or "failed".
import { ApiError } from '@vibem/shared/light';
import type { CliIO } from './io.js';
import { clean } from './output.js';

/** Time between two tries while the master is away. */
export const AWAY_POLL_MS = 5000;
/** How long a follow without a timeout of its own (`vibem run log --system -f`) puts up with an absent master. */
export const FOLLOW_AWAY_MS = 600_000;

/**
 * No answer of the master: no connection, or a gateway's 502–504. An error the master itself gives a reason for (an
 * integration that failed: 502 with `details.reason`) is an answer.
 */
export function masterAway(err: unknown): err is ApiError {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 0) return err.code === 'network_error';
  if (err.status < 502 || err.status > 504) return false;
  return typeof (err.details as { reason?: unknown } | null | undefined)?.reason !== 'string';
}

export type Outlast = <T>(poll: () => Promise<T>) => Promise<T>;

/**
 * Runs the polls of one wait: a poll the master does not answer counts as "not yet" and is made again until
 * `deadline` (ms of the IO's clock; without one, {@link FOLLOW_AWAY_MS} after the master went away), then its error is
 * thrown. Says so once per absence on stderr. Only for reads: a write is one call with its own retries (`Context.call`).
 */
export function outlast(io: Pick<CliIO, 'err' | 'sleep' | 'now'>, deadline?: number): Outlast {
  const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = io.now ?? Date.now;
  return async (poll) => {
    let until: number | undefined;
    for (;;) {
      try {
        return await poll();
      } catch (err) {
        if (!masterAway(err)) throw err;
        const first = until === undefined;
        until ??= deadline ?? now() + FOLLOW_AWAY_MS;
        const left = until - now();
        if (left <= 0) throw err;
        if (first) io.err(clean(`vibem: the master does not answer (${err.message}); still waiting…`));
        await sleep(Math.min(AWAY_POLL_MS, left));
      }
    }
  };
}
