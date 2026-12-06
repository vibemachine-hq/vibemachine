import type { Run } from '@vibem/shared';

/** How often the master looks for sleeping sessions whose wake-up is due (VM-958). */
export const WAKEUP_TICK_MS = 30_000;

export interface SessionWakeupsOptions {
  /** Sleeping (`idle`) controller and chat sessions. */
  sleeping: () => readonly Run[];
  /** The wake-up the session scheduled and has not used yet (transcript activity `wake`), or null. */
  wakeOf: (runId: string) => { at: string; reason: string | null } | null;
  /** Resumes the session with a message (controller: through its pinned delivery; chat: its input). */
  resume: (run: Run, message: string) => Promise<void>;
  now?: () => number;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

/** The message that resumes a sleeping session at its wake-up (VM-958). */
export function wakeMessage(reason: string | null): string {
  return (
    `Scheduled wake-up${reason ? ` (${reason})` : ''}: the session slept in the meantime and resumes now with ` +
    'this message. Background jobs from before the sleep are gone (their container stopped); check their results ' +
    'before relying on them, then continue.'
  );
}

/**
 * Wake-ups of sleeping sessions (VM-958, part of VM-950): a controller or chat session that scheduled a wake-up
 * (Claude `ScheduleWakeup`) and then went to sleep (idle: its container is gone) is resumed at that time with
 * {@link wakeMessage}. Each wake-up is used once: the resumed turn clears it from the transcript activity, and a resume
 * that failed is not retried for the same time (the next owner message resumes the session anyway).
 */
export class SessionWakeups {
  private readonly done = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly opts: SessionWakeupsOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Resumes every sleeping session whose wake-up is due; returns their run ids. */
  async tick(): Promise<string[]> {
    const woken: string[] = [];
    const sleeping = this.opts.sleeping().filter((r) => r.mode === 'controller' || r.mode === 'chat');
    const ids = new Set(sleeping.map((r) => r.id));
    for (const id of this.done.keys()) if (!ids.has(id)) this.done.delete(id);
    for (const run of sleeping) {
      const wake = this.opts.wakeOf(run.id);
      if (!wake || Date.parse(wake.at) > this.now() || this.done.get(run.id) === wake.at) continue;
      this.done.set(run.id, wake.at);
      try {
        await this.opts.resume(run, wakeMessage(wake.reason));
        woken.push(run.id);
      } catch (err) {
        this.opts.log?.('waking a sleeping session failed', {
          run_id: run.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return woken;
  }
}
