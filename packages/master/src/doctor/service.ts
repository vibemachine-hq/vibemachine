/**
 * The self-test service (SPEC §17.37, task VM-121): runs the checks on demand, daily and once after an upgrade (the
 * stored report was written by another version), keeps the last report (in `<data dir>/doctor.json` when there is a
 * data dir) and raises one `node` inbox item per failing check and episode — a check that stays failing does not raise
 * again; once it is ok (or gone) the next failure raises a new item.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DoctorReport,
  type DoctorCheck,
  type DoctorState,
  type DoctorStatus,
  type DoctorTrigger,
  type JsonObject,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { restrictFile } from '../fs-private.js';
import { HealthItems, quietNodeIds } from '../inbox/health.js';
import { nodeConnection, runChecks, type DoctorCheckDef, type DoctorDeps } from './checks.js';

export interface DoctorServiceOptions {
  deps: DoctorDeps;
  checks?: readonly DoctorCheckDef[];
  repos?: Pick<Repositories, 'inbox'> & Partial<Pick<Repositories, 'nodes'>>;
  events?: EventBus;
  /** How often a scheduled run is due (default 24 h; config `doctor.interval_hours`, read at each tick); the timer
   *  looks every `tickMs` (default 15 min). */
  intervalMs?: () => number;
  tickMs?: number;
  /** Delay of the first scheduled look after `start()` (default 60 s): startup and tests stay quick. */
  startDelayMs?: number;
  onError?: (err: unknown) => void;
}

/** A check result's identity across reports (episodes, inbox items). */
export const checkKey = (c: Pick<DoctorCheck, 'id' | 'node_id'>) => (c.node_id ? `${c.id}@${c.node_id}` : c.id);

const RANK: Record<DoctorStatus, number> = { ok: 0, warn: 1, fail: 2 };

export class DoctorService {
  private report: DoctorReport | null;
  private running: Promise<DoctorReport> | null = null;
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  /** Set by `stop()`: a run still in flight then records nothing (the database may be closed). */
  private stopped = false;

  constructor(private readonly opts: DoctorServiceOptions) {
    this.report = this.load();
  }

  private get file(): string | null {
    return this.opts.deps.dataDir ? join(this.opts.deps.dataDir, 'doctor.json') : null;
  }

  private load(): DoctorReport | null {
    if (!this.file) return null;
    try {
      return DoctorReport.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      return null;
    }
  }

  /** The facts the checks read (shared with the health watch, task VM-142). */
  get deps(): DoctorDeps {
    return this.opts.deps;
  }

  state(): DoctorState {
    return { report: this.report ? this.withLiveNodes(this.report) : null, running: this.running !== null };
  }

  /**
   * The stored report with each node's connection result from the node's current status (task VM-352): the report may
   * be hours old or have read the node list just before it went offline, and Diagnostics must not call a node ready
   * that the Nodes pages show unreachable. Counts and status follow; everything else stays as the run saw it.
   */
  private withLiveNodes(report: DoctorReport): DoctorReport {
    const list = this.opts.deps.nodes?.();
    if (!list) return report;
    const byId = new Map(list.map((n) => [n.id, n]));
    let changed = false;
    const checks = report.checks.map((c) => {
      const n = c.id === 'node.connection' && c.node_id ? byId.get(c.node_id) : undefined;
      if (!n) return c;
      const live = { ...c, ...nodeConnection(n) };
      if (live.status === c.status && live.detail === c.detail && live.fix === c.fix) return c;
      changed = true;
      return live;
    });
    if (!changed) return report;
    const counts = { ok: 0, warn: 0, fail: 0 };
    let status: DoctorStatus = 'ok';
    for (const c of checks) {
      counts[c.status]++;
      if (RANK[c.status] > RANK[status]) status = c.status;
    }
    return { ...report, checks, counts, status };
  }

  /** Runs the checks (joins a run in progress) and returns the new state. */
  async run(trigger: DoctorTrigger, actor = 'system'): Promise<DoctorState> {
    this.running ??= this.execute(trigger, actor).finally(() => {
      this.running = null;
    });
    await this.running;
    return this.state();
  }

  private async execute(trigger: DoctorTrigger, actor: string): Promise<DoctorReport> {
    const { deps } = this.opts;
    const started = deps.now();
    const checks = await runChecks(deps, this.opts.checks);
    const counts = { ok: 0, warn: 0, fail: 0 };
    let status: DoctorStatus = 'ok';
    for (const c of checks) {
      counts[c.status]++;
      if (RANK[c.status] > RANK[status]) status = c.status;
    }
    const previous = this.report;
    const report: DoctorReport = {
      trigger,
      vibem_version: deps.version,
      started_at: new Date(started).toISOString(),
      finished_at: new Date(deps.now()).toISOString(),
      status,
      counts,
      checks,
    };
    if (this.stopped) return report;
    this.report = report;
    if (this.file) {
      try {
        const tmp = `${this.file}.tmp`;
        writeFileSync(tmp, JSON.stringify(report), { mode: 0o600 });
        restrictFile(tmp);
        renameSync(tmp, this.file);
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
    this.raiseNewFailures(previous, report);
    this.opts.events?.publish({
      type: 'doctor.completed',
      actor,
      summary: `self-test (${trigger}): ${counts.fail} failing, ${counts.warn} warnings, ${counts.ok} ok`,
      data: { trigger, status, counts } as unknown as JsonObject,
    });
    return report;
  }

  /**
   * Health items (task VM-125): one `health` item per failing check and episode (urgent), kept open while the check
   * fails; a check that passes again (or is gone from the report) resolves it with "recovered after <duration>".
   */
  private raiseNewFailures(_previous: DoctorReport | null, report: DoctorReport): void {
    if (!this.opts.repos) return;
    const health = new HealthItems({ repos: this.opts.repos, events: this.opts.events, now: this.opts.deps.now });
    const failing = new Set<string>();
    // Test machines joined as nodes (VM-667) are fixtures of a run: no items about them.
    const quiet = quietNodeIds(this.opts.repos);
    for (const c of report.checks) {
      if (c.status === 'ok' || (c.node_id && quiet.has(c.node_id))) continue;
      const key = `doctor:${checkKey(c)}`;
      // A warning keeps an item the health watch (task VM-142) opened for it; only failures raise one here.
      failing.add(key);
      if (c.status !== 'fail') continue;
      try {
        health.raise({
          key,
          title: `Self-test: ${c.title}${c.node_name && !c.title.includes(c.node_name) ? ` (${c.node_name})` : ''} failed`,
          context: `${c.detail}\n\nFix: ${c.fix ?? '—'}\n\nRe-run the self-test after fixing it: \`vibem doctor\` (or Diagnose with controller). This item resolves itself when the check passes.`,
          urgency: 'urgent',
          ...(c.node_id ? { node_id: c.node_id } : {}),
        });
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
    for (const item of health.openWith('doctor:')) {
      if (failing.has(item.dedup_key!)) continue;
      try {
        // Only items opened before the checks read their facts: an outage raised meanwhile (a node going offline
        // while the self-test ran, VM-352) is not "recovered" by the older reading.
        health.resolve(item.dedup_key!, 'the self-test passes again', { openedBefore: Date.parse(report.started_at) });
      } catch (err) {
        this.opts.onError?.(err);
      }
    }
  }

  /** Starts the schedule: a run now when the stored report is from another version, then daily. */
  start(): void {
    if (this.timer) return;
    const due = () => {
      const last = this.report;
      if (last && last.vibem_version !== this.opts.deps.version) return 'upgrade' as const;
      if (!last || this.opts.deps.now() - Date.parse(last.finished_at) >= (this.opts.intervalMs?.() ?? 86_400_000)) {
        return last ? ('daily' as const) : ('upgrade' as const);
      }
      return null;
    };
    const tick = () => {
      const trigger = due();
      if (trigger && !this.running) this.run(trigger).catch((err: unknown) => this.opts.onError?.(err));
    };
    this.stopped = false;
    const delay = this.opts.startDelayMs ?? 60_000;
    if (delay <= 0) tick();
    else {
      this.first = setTimeout(tick, delay);
      this.first.unref();
    }
    this.timer = setInterval(tick, this.opts.tickMs ?? 15 * 60_000);
    this.timer.unref();
  }

  /** Stops the schedule without waiting for a run in flight (shutdown stays quick); that run records nothing. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = this.first = undefined;
  }

  /** Waits for a run in progress (tests, shutdown). */
  async idle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }
}
