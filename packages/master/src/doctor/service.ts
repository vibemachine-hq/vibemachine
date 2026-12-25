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
import { DOCTOR_TRIGGER_TEXT, plural } from '@vibem/shared/light';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { restrictFile } from '../fs-private.js';
import { HealthItems, quietNodeIds } from '../inbox/health.js';
import { nodeConnection, nodeRuntime, runChecks, type DoctorCheckDef, type DoctorDeps } from './checks.js';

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

/** Two readings of one check say the same thing. */
const same = (a: Pick<DoctorCheck, 'status' | 'detail' | 'fix'>, b: Pick<DoctorCheck, 'status' | 'detail' | 'fix'>) =>
  a.status === b.status && a.detail === b.detail && a.fix === b.fix;

const withoutAction = ({ action: _action, ...rest }: DoctorCheck): DoctorCheck => rest;

export class DoctorService {
  private report: DoctorReport | null;
  private running: Promise<DoctorReport> | null = null;
  private timer: NodeJS.Timeout | undefined;
  private first: NodeJS.Timeout | undefined;
  /** Set by `stop()`: a run still in flight then records nothing (the database may be closed). */
  private stopped = false;
  /** The health watch's last tick (task VM-605): its results replace the report's older ones in `state()`. */
  private watch: { at: number; checks: readonly DoctorCheck[] } | null = null;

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
    return {
      report: this.report ? this.current(this.report) : null,
      running: this.running !== null,
      watched_at: this.watch ? new Date(this.watch.at).toISOString() : null,
    };
  }

  /**
   * Records the health watch's tick (task VM-605): `started` is when its checks read their facts. The stored report
   * keeps the full run; `state()` shows these newer results in its place, so the node page and Diagnostics agree with
   * the health items the watch raises.
   */
  recordWatch(checks: readonly DoctorCheck[], started: number): void {
    this.watch = { at: started, checks };
  }

  /** The stored report with the newer results: the health watch's last tick, then each node's live status. */
  private current(report: DoctorReport): DoctorReport {
    let checks: readonly DoctorCheck[] = report.checks;
    const watch = this.watch;
    if (watch && watch.at > Date.parse(report.started_at)) {
      const at = new Date(watch.at).toISOString();
      const newer = new Map(watch.checks.map((c) => [checkKey(c), c]));
      checks = checks.map((c) => {
        const w = newer.get(checkKey(c));
        if (!w) return c;
        newer.delete(checkKey(c));
        return same(w, c) ? c : { ...w, checked_at: at };
      });
      // Results the full run did not have (a node joined, Docker started reporting) come after the report's own.
      checks = [...checks, ...[...newer.values()].map((c) => ({ ...c, checked_at: at }))];
    }
    checks = this.withLiveNodes(checks);
    if (checks === report.checks) return report;
    const counts = { ok: 0, warn: 0, fail: 0 };
    let status: DoctorStatus = 'ok';
    for (const c of checks) {
      counts[c.status]++;
      if (RANK[c.status] > RANK[status]) status = c.status;
    }
    return { ...report, checks: [...checks], counts, status };
  }

  /**
   * Each node's connection (task VM-352) and container runtime (task VM-605) result from the node's current status:
   * the report may be hours old or have read the node list just before it went offline, and Diagnostics must not call
   * a node ready that the Nodes pages show unreachable, or Docker running that the node's heartbeat says is down.
   */
  private withLiveNodes(checks: readonly DoctorCheck[]): readonly DoctorCheck[] {
    const list = this.opts.deps.nodes?.();
    if (!list) return checks;
    const byId = new Map(list.map((n) => [n.id, n]));
    const now = new Date(this.opts.deps.now()).toISOString();
    let changed = false;
    const live = (c: DoctorCheck): DoctorCheck => {
      const n = c.node_id ? byId.get(c.node_id) : undefined;
      if (!n) return c;
      if (c.id === 'node.connection') {
        // The stored result's action goes with it (VM-2820): a ready node offers no Uncordon.
        const r = { ...withoutAction(c), ...nodeConnection(n) };
        return same(r, c) ? c : { ...r, checked_at: now };
      }
      if (c.id === 'node.runtime') {
        const r = nodeRuntime(n);
        return !r || same(r, c) ? c : { ...withoutAction(c), ...r, checked_at: n.last_heartbeat?.at ?? now };
      }
      return c;
    };
    const out = checks.map((c) => {
      const r = live(c);
      if (r !== c) changed = true;
      return r;
    });
    // A runtime failure the report has no result for yet (the node did not report Docker when it ran).
    for (const n of list) {
      if (out.some((c) => c.id === 'node.runtime' && c.node_id === n.id)) continue;
      const r = nodeRuntime(n);
      if (r?.status !== 'fail') continue;
      out.push({
        scope: 'node',
        node_id: n.id,
        node_name: n.name,
        ...r,
        checked_at: n.last_heartbeat?.at ?? now,
      } as DoctorCheck);
      changed = true;
    }
    return changed ? out : checks;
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
      summary: `self-test (${DOCTOR_TRIGGER_TEXT[trigger]}): ${counts.fail} failing, ${plural(counts.warn, 'warning')}, ${counts.ok} ok`,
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
    for (const item of health.episodesWith('doctor:')) {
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
        // No stored report: the instance's first self-test, not an upgrade (VM-415).
        return last ? ('daily' as const) : ('first' as const);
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
