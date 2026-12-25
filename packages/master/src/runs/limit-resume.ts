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
   * Why the run may not resume now (its project put away or its node drained, VM-2331; the project's daily budget hold,
   * VM-2029; no free cluster or node slot, VM-2035; no room on its node, VM-2491), or null: the session keeps
   * waiting while it lasts and still ends after {@link LIMIT_KEEP_MAX_MS}.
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
  /** Runs whose resume is under way: the tick and the scheduler's pass never both resume one. */
  private readonly resuming = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly opts: LimitedSessionsOptions) {
    this.now = opts.now ?? Date.now;
  }

  /**
   * Resumes or expires every kept session that is due; returns the ids of the resumed runs. The scheduler's pass gives
   * them their turn for a slot first ({@link due}, {@link resume}); this look also runs while the scheduler is off.
   */
  async tick(): Promise<string[]> {
    const resumed: string[] = [];
    for (const { id } of this.kept()) {
      // Read again: a scheduler pass may have resumed it while an earlier one was awaited.
      const run = this.kept().find((r) => r.id === id);
      if (!run) continue;
      this.opts.sync?.(run);
      if (this.resting(run)) continue;
      const target = this.target(run);
      const wait = 'why' in target ? target.why : (this.opts.held?.(run) ?? null);
      if (wait !== null) {
        if (this.over(run)) await this.expire(run, wait);
      } else if (await this.resume(run)) resumed.push(id);
    }
    return resumed;
  }

  /**
   * The kept runs that could go on now but for a free slot (VM-2357), longest kept first: their node is connected and an
   * account can serve them. The scheduler orders them among the projects' new runs; one still limited is not listed.
   */
  due(): Run[] {
    const runs = this.kept();
    for (const run of runs) this.opts.sync?.(run);
    return runs
      .filter((run) => !this.resting(run) && !('why' in this.target(run)))
      .sort((a, b) => this.keptAt(a) - this.keptAt(b));
  }

  /** Resumes a kept run if nothing holds it now; false = it goes on waiting (or ended: its resumes failed for 36 h). */
  async resume(run: Run): Promise<boolean> {
    if (this.resuming.has(run.id)) return false;
    const target = this.target(run);
    if ('why' in target || this.opts.held?.(run)) return false;
    // Its last wake-up failed on the node past the 36 h (VM-2477): it ends like one whose resume was refused then.
    if (this.wakeFailedAt(run) - this.keptAt(run) >= (this.opts.maxKeepMs ?? LIMIT_KEEP_MAX_MS)) {
      await this.expire(run, null);
      return false;
    }
    const { account, from } = target;
    this.resuming.add(run.id);
    try {
      await this.opts.resume(run, limitResumeMessage(from ? { from, to: account.name } : null), from ? account : null);
      this.since.delete(run.id);
      this.failed.delete(run.id);
      return true;
    } catch (err) {
      this.failed.set(run.id, this.now());
      this.opts.log?.('resuming a limited session failed', {
        run_id: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
      // Past its 36 h: it ends instead of being retried every 5 min for ever (VM-2030).
      if (this.over(run)) await this.expire(run, null);
      return false;
    } finally {
      this.resuming.delete(run.id);
    }
  }

  /** The kept runs now, without those being resumed; forgets what it knew of runs no longer kept. */
  private kept(): Run[] {
    // A soft-stopped run kept on the limit is ended when its window is over (RunService.finishSoftStops, VM-1803):
    // resuming it would spend the usage the stop was meant to save.
    const kept = this.opts.idle().filter((r) => isLimitKept(r) && !r.stamps?.soft_stop);
    const ids = new Set(kept.map((r) => r.id));
    for (const id of [...this.since.keys()]) if (!ids.has(id)) this.since.delete(id);
    for (const id of [...this.failed.keys()]) if (!ids.has(id)) this.failed.delete(id);
    for (const id of ids) if (!this.since.has(id)) this.since.set(id, this.now());
    return kept.filter((r) => !this.resuming.has(r.id));
  }

  /** Whether its last resume failed only just now: refused, or on the node before the agent started (VM-2477). */
  private resting(run: Run): boolean {
    const last = Math.max(this.failed.get(run.id) ?? 0, this.wakeFailedAt(run));
    return last > 0 && this.now() - last < LIMIT_RESUME_RETRY_MS;
  }

  /** When its last wake-up failed on the node, else 0. */
  private wakeFailedAt(run: Run): number {
    return Date.parse(run.stamps?.wake_failed_at ?? '') || 0;
  }

  private over(run: Run): boolean {
    return this.now() - this.keptAt(run) >= (this.opts.maxKeepMs ?? LIMIT_KEEP_MAX_MS);
  }

  /** The account the run can go on with now (`from` = the account it leaves), or why there is none. */
  private target(run: Run): { account: Account; from: string | null } | { why: string } {
    if (!run.session_ref) return { why: 'it has no provider session to resume' };
    if (!run.node_id || !this.opts.connected(run.node_id)) return { why: 'its node is not connected' };
    const current = run.account_id ? this.opts.account(run.account_id) : undefined;
    if (current && this.opts.usable(current, run)) return { account: current, from: null };
    const other = this.opts.another(run, current);
    if (other) return { account: other, from: current?.name ?? 'its account' };
    const until = current?.limited_until ? ` (${current.name} limited until ${current.limited_until})` : '';
    return { why: `no ${run.provider} account could resume it${until}` };
  }

  /** When the run's session was kept: its stored stamp, never later than this master saw it. */
  private keptAt(run: Run): number {
    const stored = Date.parse(run.stamps?.limit_kept_at ?? '');
    const seen = this.since.get(run.id) ?? this.now();
    return Number.isFinite(stored) ? Math.min(stored, seen) : seen;
  }

  /** Ends the run with what it waited for at the end (VM-2357); null = its resumes failed. */
  private async expire(run: Run, wait: string | null): Promise<void> {
    const hours = Math.round((this.opts.maxKeepMs ?? LIMIT_KEEP_MAX_MS) / 3600_000);
    const reason =
      wait === null
        ? `usage limit: the kept session could not be resumed within ${hours} h (its resumes failed)`
        : `usage limit: the kept session could not resume within ${hours} h: ${wait}`;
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
