/**
 * Node self-shedding under sustained overload (task VM-1048, part of VM-1030).
 *
 * Run containers already have a lower CPU weight than the node agent (VM-130), but a weight only orders who gets CPU
 * first: eight runs that each may use every core still drive the load far above the core count, and the host (the
 * agent's probes, the owner's shell) crawls. When the 1-minute load stays above cores × `max_load_per_core` for
 * {@link SHED_AFTER_MS}, the node halves the CPU limit of its newest running run (through the same live `limits`
 * update the owner's control uses) and says so in that run's transcript; each further sustained window sheds the next
 * newest. Once the load has stayed below the threshold for {@link RESTORE_AFTER_MS}, the runs get their limits back,
 * one per window, the most recently shed first. Short spikes do nothing, runs are never killed or frozen, and a run
 * whose CPU limit the owner changed is left alone.
 */

/** A run the shedder may throttle, as the run executor reports it. */
export interface SheddableRun {
  runId: string;
  /** When its container started (newest first is shed first). */
  startedAt: number;
  /** Its CPU limit now. */
  cpus: number;
  /** The shedder lowered its limit (and will restore it). */
  shed: boolean;
  /** The owner or a controller changed its CPU limit: never touched. */
  pinned: boolean;
  /** The node setting the master sent with the run (absent = {@link DEFAULT_MAX_LOAD_PER_CORE}, 0 = off). */
  maxLoadPerCore?: number;
}

export interface ShedTarget {
  sheddable(): SheddableRun[];
  shed(runId: string, cpus: number, text: string): Promise<void>;
  unshed(runId: string, text: string): Promise<void>;
}

export interface LoadSample {
  /** 1-minute load average. */
  load: number;
  cores: number;
}

export const SHED_AFTER_MS = 2 * 60_000;
export const RESTORE_AFTER_MS = 3 * 60_000;
export const SHED_INTERVAL_MS = 10_000;
/** The node setting's default (`max_load_per_core`, VM-1042), for runs started by masters that do not send it. */
export const DEFAULT_MAX_LOAD_PER_CORE = 1.5;
/** A shed run keeps at least this many CPUs. */
export const SHED_MIN_CPUS = 0.5;

/** The CPU limit a shed run gets: half, at least {@link SHED_MIN_CPUS}, rounded to 0.1. */
export function shedCpus(cpus: number): number {
  return Math.max(SHED_MIN_CPUS, Math.round((cpus / 2) * 10) / 10);
}

const fmt = (n: number) => String(Math.round(n * 10) / 10);

export class LoadShedder {
  private overSince: number | null = null;
  private underSince: number | null = null;
  private busy = false;

  constructor(
    private readonly opts: {
      target: ShedTarget;
      sample: () => LoadSample | null;
      now?: () => number;
      log?: (msg: string) => void;
      shedAfterMs?: number;
      restoreAfterMs?: number;
    },
  ) {}

  /** One look at the load (every {@link SHED_INTERVAL_MS}); at most one shed or restore per call. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.step();
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<void> {
    const now = (this.opts.now ?? Date.now)();
    const sample = this.opts.sample();
    const runs = this.opts.target.sheddable();
    if (!sample || sample.cores <= 0 || runs.length === 0) {
      this.overSince = this.underSince = null;
      return;
    }
    // Every run carries the node's setting; the newest start has the current value.
    const newest = [...runs].sort((a, b) => b.startedAt - a.startedAt);
    const perCore = newest[0]!.maxLoadPerCore ?? DEFAULT_MAX_LOAD_PER_CORE;
    const shed = newest.filter((r) => r.shed);
    if (perCore <= 0) {
      // Turned off: give back what was taken.
      this.overSince = this.underSince = null;
      for (const r of shed) await this.restore(r, 'load shedding is off');
      return;
    }
    const threshold = sample.cores * perCore;
    const what = `load ${fmt(sample.load)}/${sample.cores} cores, threshold ${fmt(threshold)}`;
    if (sample.load > threshold) {
      this.underSince = null;
      this.overSince ??= now;
      if (now - this.overSince < (this.opts.shedAfterMs ?? SHED_AFTER_MS)) return;
      const victim = newest.find((r) => !r.shed && !r.pinned && shedCpus(r.cpus) < r.cpus);
      this.overSince = now; // the next run only after another sustained window
      if (!victim) return;
      const to = shedCpus(victim.cpus);
      const mins = Math.round((this.opts.shedAfterMs ?? SHED_AFTER_MS) / 60_000);
      await this.apply(
        () =>
          this.opts.target.shed(
            victim.runId,
            to,
            `CPU limit ${fmt(victim.cpus)} → ${fmt(to)}: the node is overloaded (${what}, for ${mins} min); ` +
              'restored when the load drops',
          ),
        victim.runId,
      );
      return;
    }
    this.overSince = null;
    if (shed.length === 0) {
      this.underSince = null;
      return;
    }
    this.underSince ??= now;
    if (now - this.underSince < (this.opts.restoreAfterMs ?? RESTORE_AFTER_MS)) return;
    this.underSince = now;
    await this.restore(shed[0]!, `the load dropped (${what})`);
  }

  private restore(run: SheddableRun, why: string): Promise<void> {
    return this.apply(() => this.opts.target.unshed(run.runId, `CPU limit restored: ${why}`), run.runId);
  }

  private async apply(fn: () => Promise<void>, runId: string): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.opts.log?.(`load shedding of run ${runId} failed: ${(err as Error).message}`);
    }
  }
}
