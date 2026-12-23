import type { Account, Run } from '@vibem/shared';
import { strictPinMet } from '../tasks/run-profile.js';
import { isInteractive } from './dispatch.js';

/** How often the master looks for kept limited sessions to resume (VM-1677). */
export const LIMIT_RESUME_TICK_MS = 60_000;
/** A resume that failed (node busy, unreachable) is tried again after this long at the earliest. */
export const LIMIT_RESUME_RETRY_MS = 5 * 60_000;
/**
 * A kept session ends `limited` after this long without a usable account (VM-1677): its tasks go back to the queue as
 * before, so a long (weekly) limit does not hold them for days. The node keeps the dir longer (14 days), never shorter.
 */
export const LIMIT_KEEP_MAX_MS = 36 * 3600_000;

/**
 * A work run whose node kept its session on a usage limit (VM-1677): `idle` although it is no controller or chat
 * session and was not taken over — the only way a work run goes idle.
 */
export function isLimitKept(run: Pick<Run, 'status' | 'mode' | 'takeover'>): boolean {
  return run.status === 'idle' && !isInteractive(run);
}

/** The message that resumes a kept session after its limit (VM-1677). */
export function limitResumeMessage(moved: { from: string; to: string } | null): string {
  return (
    (moved
      ? `The usage limit of account ${moved.from} is still on; this session moved to account ${moved.to} of the ` +
        'same provider and resumes now.'
      : 'The usage limit reset; this session resumes now.') +
    ' Its container was restarted: background jobs and servers from before the limit are gone, the worktree and its ' +
    'commits are as you left them. Continue the task where you stopped; do not start it over.'
  );
}

/**
 * Whether a kept session may move to `to` (VM-2029): every run profile of its tasks without `allow_fallback` must allow
 * that account, as at placement (VM-1911: a pin that cannot take the run waits, never silently elsewhere). A
 * `provider:<p>` pin allows any account of that provider; a named pin only the named account.
 */
export function keptMoveAllowed(
  run: Pick<Run, 'provider' | 'model'>,
  to: Pick<Account, 'id'>,
  profiles: readonly Parameters<typeof strictPinMet>[0][],
  accounts: { getByName(name: string): { id: string } | undefined },
): boolean {
  const moved = { account_id: to.id, provider: run.provider, model: run.model };
  return profiles.every((p) => strictPinMet(p, moved, accounts));
}

export interface LimitedSessionsOptions {
  /** Idle runs (the kept ones are picked with {@link isLimitKept}). */
  idle: () => readonly Run[];
  account: (id: string) => Account | undefined;
  /** Whether `account` can serve `run` on its node now (AccountService.usable with the run's provider/project/node). */
  usable: (account: Account, run: Run) => boolean;
  /**
   * Another usable account of the run's provider on its node, of the same login kind (a node login's CLI state is
   * copied between node logins; a vault account's lives in the kept session dir), or null.
   */
  another: (run: Run, current: Account | undefined) => Account | null;
  /**
   * Why the run may not resume now (its project put away or its node drained, VM-2331; the project's daily budget hold, VM-2029; no free cluster or node slot, VM-2035),
   * or null: the session keeps waiting while it lasts and still ends after {@link LIMIT_KEEP_MAX_MS}.
   */
  held?: (run: Run) => string | null;
  /** Before each look at a kept run: whether it steps aside for the other provider now (VM-2328). */
  sync?: (run: Run) => void;
  /** Whether the run's node is connected (its kept worktree lives there). */
  connected: (nodeId: string) => boolean;
  /** Resumes the session on its node, on `moveTo` when given (RunService.resumeLimited). */
  resume: (run: Run, message: string, moveTo: Account | null) => Promise<void>;
  /** Ends a kept session for good: `limited`, its tasks back to the queue (RunService.endLimitKept). */
  expire: (run: Run, reason: string) => Promise<void> | void;
  now?: () => number;
  maxKeepMs?: number;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

/**
 * Resumes work runs kept on a usage limit (VM-1677, proposal VM-1597 §3.1 change 3): the node kept the worktree and
 * the provider session; once the run's account is usable again (its reset passed) the same session resumes there, or
 * — while it is still limited — on the next usable account of the same provider (its CLI state copied over by the node,
 * SPEC §17.30). The transcript continues; no new run re-reads the task. A session nobody can resume within
 * {@link LIMIT_KEEP_MAX_MS} of its keep (stored on the run, so a master restart does not restart the clock) ends
 * `limited` as before, also one whose resumes keep failing (VM-2030).
 */
export class LimitedSessions {
  /**
   * Since when this master saw each kept run: the keep's age falls back to it for a run kept before the keep was
   * stored (`stamps.limit_kept_at`, VM-2030); the earlier of the two counts.
   */
  private readonly since = new Map<string, number>();
  /** The last failed resume per run (retried after {@link LIMIT_RESUME_RETRY_MS}). */
  private readonly failed = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: LimitedSessionsOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Resumes or expires every kept session that is due; returns the ids of the resumed runs. */
  async tick(): Promise<string[]> {
    const now = this.now();
    // A soft-stopped run kept on the limit is ended when its window is over (RunService.finishSoftStops, VM-1803):
    // resuming it would spend the usage the stop was meant to save.
    const kept = this.opts.idle().filter((r) => isLimitKept(r) && !r.stamps?.soft_stop);
    const ids = new Set(kept.map((r) => r.id));
    for (const id of [...this.since.keys()]) if (!ids.has(id)) this.since.delete(id);
    for (const id of [...this.failed.keys()]) if (!ids.has(id)) this.failed.delete(id);
    const resumed: string[] = [];
    for (const run of kept) {
      if (!this.since.has(run.id)) this.since.set(run.id, now);
      this.opts.sync?.(run);
      const over = now - this.keptAt(run) >= (this.opts.maxKeepMs ?? LIMIT_KEEP_MAX_MS);
      const last = this.failed.get(run.id);
      if (last !== undefined && now - last < LIMIT_RESUME_RETRY_MS) continue;
      const current = run.account_id ? this.opts.account(run.account_id) : undefined;
      let target: Account | null = null;
      let moved = false;
      if (run.node_id && run.session_ref && this.opts.connected(run.node_id)) {
        if (current && this.opts.usable(current, run)) target = current;
        else {
          target = this.opts.another(run, current);
          moved = !!target;
        }
      }
      if (!target || this.opts.held?.(run)) {
        if (over) await this.expire(run, current);
        continue;
      }
      try {
        const message = limitResumeMessage(moved ? { from: current?.name ?? 'its account', to: target.name } : null);
        await this.opts.resume(run, message, moved ? target : null);
        this.since.delete(run.id);
        this.failed.delete(run.id);
        resumed.push(run.id);
      } catch (err) {
        this.failed.set(run.id, now);
        this.opts.log?.('resuming a limited session failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
        // Past its 36 h: it ends instead of being retried every 5 min for ever (VM-2030).
        if (over) await this.expire(run, current, true);
      }
    }
    return resumed;
  }

  /** When the run's session was kept: its stored stamp, never later than this master saw it. */
  private keptAt(run: Run): number {
    const stored = Date.parse(run.stamps?.limit_kept_at ?? '');
    const seen = this.since.get(run.id)!;
    return Number.isFinite(stored) ? Math.min(stored, seen) : seen;
  }

  private async expire(run: Run, account: Account | undefined, failing = false): Promise<void> {
    const hours = Math.round((this.opts.maxKeepMs ?? LIMIT_KEEP_MAX_MS) / 3600_000);
    const reason = failing
      ? `usage limit: the kept session could not be resumed within ${hours} h (its resumes failed)`
      : `usage limit: no ${run.provider} account could resume the kept session within ${hours} h` +
        (account?.limited_until ? ` (${account.name} limited until ${account.limited_until})` : '');
    try {
      await this.opts.expire(run, reason);
    } catch (err) {
      this.opts.log?.('ending a kept limited session failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.since.delete(run.id);
  }
}
