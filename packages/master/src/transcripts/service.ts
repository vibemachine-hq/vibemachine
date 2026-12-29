/**
 * Transcript ingestion and reads (SPEC §3.3 `run.event`, API.md `GET /runs/:id/transcript`; task 39). The node sends
 * each run's output as entries with consecutive seqs, in order and from the first one not acknowledged; the master skips
 * duplicates from replays and answers with the highest stored seq, which the node uses to trim its spool. Seqs missing
 * before an entry are gone on both sides (a batch the master could not store, or lines a power loss took after their
 * ack): one `error` entry stands in for them and the transcript goes on (VM-2430). Entries are redacted before they are stored. The first `session` event sets the run's `session_ref`
 * (provider session id for resume); every stored batch is published as an ephemeral `run.event` for live views.
 */
import { boundedSet } from '../bounded-map.js';
import type {
  AgentEvent,
  Run,
  RunAgentActivity,
  RunBackgroundTask,
  RunTranscript,
  TranscriptEntry,
} from '@vibem/shared';
import type { EventBus } from '../events/bus.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { AccountService } from '../accounts/index.js';
import type { UsageService } from '../usage/index.js';
import type { HealthItems } from '../inbox/health.js';
import type { TranscriptStore } from './store.js';

export interface TranscriptServiceOptions {
  repos: Pick<Repositories, 'runs'> & Partial<Pick<Repositories, 'transcriptIndex'>>;
  store: TranscriptStore;
  events?: EventBus;
  /** Records `usage` events (task 157). */
  usage?: Pick<UsageService, 'record' | 'recordLive' | 'sessionReported'>;
  /** Account state from `limit` and auth `error` events (task 41). */
  accounts?: Pick<AccountService, 'observe'>;
  /** Redacts secrets (vault values, token patterns) from stored text. */
  redact?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** Reports an entry that could not be stored as is (VM-630). */
  health?: Pick<HealthItems, 'raise'>;
}

/**
 * A copy of `value` with `redact` applied to every string (array items and object values; keys stay as they are).
 * Objects that are not plain JSON objects are returned unchanged.
 */
export function redactStrings<T>(value: T, redact: (text: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redact(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = walk(x);
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

export type TranscriptFormat = 'normalized' | 'raw';

export type TranscriptPage = RunTranscript;

/** What the transcript says the agent is doing (run monitor, task 183; background tasks and wake-ups, task VM-240). */
export type RunActivity = RunAgentActivity;

/** Finished background tasks kept in the activity (the most recent ones). */
const FINISHED_KEPT = 10;

/** The activity plus what tracking needs (the store position, the turn state, every background task by id). */
interface Tracked {
  seq: number;
  last_tool: RunActivity['last_tool'];
  subagent_calls: number;
  last_event_at: string | null;
  tasks: Map<string, RunBackgroundTask>;
  wake: RunActivity['wake'];
  /** The session's last turn ended (a `result`) and no later turn started yet. */
  turnEnded: boolean;
  /** The finished session waits for leftover background commands, or was stopped for them (VM-966). */
  leftover: NonNullable<RunActivity['leftover']> | null;
}

/** Runs whose activity is kept between calls (VM-688). */
export const ACTIVITIES_KEPT = 200;
const OPEN_TASK = new Set(['started', 'running']);

/** Tool names that start a subagent (Claude `Task`/`Agent`). */
const SUBAGENT_TOOLS = new Set(['Task', 'Agent']);

export class TranscriptService {
  /** Per run, the activity up to `seq` (built lazily from the store, then kept current by `ingest`). */
  private readonly activities = new Map<string, Tracked>();
  /** Runs with a dropped entry already logged and reported (one report per run, not one per entry). */
  private readonly dropped = new Set<string>();

  constructor(private readonly opts: TranscriptServiceOptions) {}

  /** The run's latest tool call, subagent calls and last event time (task 183). */
  activity(runId: string): RunActivity {
    const last = this.opts.store.lastSeq(runId);
    let a = this.activities.get(runId);
    if (!a) {
      a = {
        last_tool: null,
        subagent_calls: 0,
        last_event_at: null,
        seq: 0,
        tasks: new Map(),
        wake: null,
        turnEnded: false,
        leftover: null,
      };
    }
    // The most recently asked-for runs only (VM-688: every run ever viewed stayed); a dropped one is rebuilt from the store.
    boundedSet(this.activities, runId, a, ACTIVITIES_KEPT);
    // Catch up from the store (first call after a master start, or entries this process did not see).
    while (a.seq < last) {
      const batch = this.opts.store.read(runId, a.seq, 1000);
      if (batch.length === 0) break;
      for (const e of batch) this.track(a, e);
    }
    const all = [...a.tasks.values()];
    const open = all.filter((t) => OPEN_TASK.has(t.status));
    const finished = all
      .filter((t) => !OPEN_TASK.has(t.status))
      .sort((x, y) => (y.ended_at ?? '').localeCompare(x.ended_at ?? ''))
      .slice(0, FINISHED_KEPT);
    return {
      last_tool: a.last_tool,
      subagent_calls: a.subagent_calls,
      last_event_at: a.last_event_at,
      background: [...open, ...finished],
      wake: a.wake,
      waiting: a.turnEnded && (a.wake !== null || open.length > 0),
      turn_ended: a.turnEnded,
      leftover: a.leftover,
    };
  }

  private track(a: Tracked, e: TranscriptEntry): void {
    a.seq = e.seq;
    if (e.events.length > 0) a.last_event_at = e.at;
    for (const raw of e.events) {
      const ev = raw as { kind: string; [k: string]: unknown };
      const str = (k: string) => (typeof ev[k] === 'string' ? (ev[k] as string) : null);
      // The next turn started (its first text or tool call after a result): the wake-up it waited for is spent.
      if ((ev.kind === 'text' || ev.kind === 'tool') && a.turnEnded) {
        a.turnEnded = false;
        a.wake = null;
      }
      if (ev.kind === 'result') a.turnEnded = true;
      else if (ev.kind === 'leftover') {
        // The node waits for (or stopped) what a finished session left running (VM-966).
        const commands = Array.isArray(ev.commands)
          ? ev.commands.filter((c): c is string => typeof c === 'string').slice(0, 20)
          : [];
        const until = str('until') ?? e.at;
        a.leftover =
          ev.state === 'killed'
            ? { until: a.leftover?.until ?? until, commands, killed_at: until }
            : { until, commands, killed_at: null };
      } else if (ev.kind === 'tool') {
        const name = str('name') ?? '?';
        a.last_tool = { name, at: e.at };
        if (SUBAGENT_TOOLS.has(name)) a.subagent_calls++;
      } else if (ev.kind === 'wakeup_scheduled') {
        const delay = typeof ev.delaySeconds === 'number' ? ev.delaySeconds : null;
        a.wake =
          delay === null
            ? null
            : { at: new Date(Date.parse(e.at) + delay * 1000).toISOString(), reason: str('reason') };
      } else if (ev.kind === 'background_task') {
        const raw = str('id');
        if (!raw) continue;
        // A notification naming only the task id (a Monitor event or expiry, VM-387) belongs to the task started under
        // its tool-use id.
        const id = a.tasks.has(raw)
          ? raw
          : ([...a.tasks.values()].find((t) => t.task_id !== null && t.task_id === raw)?.id ?? raw);
        const status = str('status') as RunBackgroundTask['status'] | null;
        const prev = a.tasks.get(id);
        const task: RunBackgroundTask = prev ?? {
          id,
          task_id: null,
          tool: null,
          description: null,
          command: null,
          status: 'started',
          started_at: e.at,
          ended_at: null,
          exit_code: null,
          output_path: null,
          summary: null,
        };
        task.task_id = str('taskId') ?? task.task_id;
        task.tool = str('tool') ?? task.tool;
        task.description = str('description') ?? task.description;
        task.command = str('command') ?? task.command;
        task.output_path = str('outputPath') ?? task.output_path;
        task.summary = str('summary') ?? task.summary;
        if (typeof ev.exitCode === 'number') task.exit_code = ev.exitCode;
        if (status && ['started', 'running', 'completed', 'failed', 'killed'].includes(status)) {
          // A late `running` (the CLI's answer) never reopens a finished task.
          if (!(status === 'running' && !OPEN_TASK.has(task.status))) task.status = status;
          if (!OPEN_TASK.has(status)) task.ended_at = e.at;
        }
        a.tasks.set(id, task);
      }
    }
  }

  /** Stores the new entries of a `run.event` from node `nodeId`; returns the seq to acknowledge. */
  ingest(nodeId: string, runId: string, entries: readonly TranscriptEntry[]): number {
    const { store, repos } = this.opts;
    const run = repos.runs.get(runId);
    if (!run || run.node_id !== nodeId) {
      // Not this node's run (or deleted): acknowledge everything so the node drops it, store nothing.
      this.opts.log?.('transcript for an unknown or foreign run dropped', { run_id: runId, node_id: nodeId });
      return Math.max(0, ...entries.map((e) => e.seq));
    }
    let last = store.lastSeq(runId);
    const fresh: TranscriptEntry[] = [];
    for (const e of entries) {
      if (e.seq <= last) continue; // replayed duplicate
      if (e.seq !== last + 1) fresh.push(this.lost(run, last + 1, e));
      fresh.push(this.cleanSafe(runId, run, e));
      last = e.seq;
    }
    if (fresh.length === 0) return last;
    store.append(runId, fresh);
    this.index(runId, fresh);
    const activity = this.activities.get(runId);
    if (activity && activity.seq === fresh[0]!.seq - 1) for (const e of fresh) this.track(activity, e);
    this.updateRun(run, fresh);
    if (this.opts.usage) {
      // The provider conversation each usage belongs to (VM-2252): the run's before these entries, then as reported.
      let thread = run.session_ref;
      for (const e of fresh) {
        for (const ev of e.events) {
          if (ev.kind === 'usage')
            this.opts.usage.record(run, e.at, ev as unknown as Parameters<UsageService['record']>[2], thread);
          // Live usage while a turn runs (task VM-938); a new provider process settles what never got a result.
          else if (ev.kind === 'usage_live' && typeof ev.id === 'string')
            this.opts.usage.recordLive(run, e.at, ev as unknown as Parameters<UsageService['recordLive']>[2]);
          else if (ev.kind === 'session') {
            this.opts.usage.sessionReported(run, thread, ev.newProcess === true);
            if (typeof ev.sessionId === 'string' && ev.sessionId) thread = ev.sessionId.slice(0, 200);
          }
        }
      }
    }
    if (this.opts.accounts) {
      for (const e of fresh) {
        for (const ev of e.events) {
          if (ev.kind === 'limit' || ev.kind === 'error' || ev.kind === 'result' || ev.kind === 'rate_windows')
            this.opts.accounts.observe(run, ev as unknown as AgentEvent);
        }
      }
    }
    this.opts.events?.publish({
      type: 'run.event',
      actor: `node:${nodeId}`,
      project_id: run.project_id,
      run_id: runId,
      node_id: nodeId,
      data: { run_id: runId, entries: fresh.map(({ seq, at, events }) => ({ seq, at, events })) } as never,
    });
    return last;
  }

  /**
   * Adds entries to the search index (task VM-9) when they follow what is indexed; otherwise catches the run up from
   * the store. Index failures never fail ingestion.
   */
  private index(runId: string, fresh: readonly TranscriptEntry[]): void {
    const idx = this.opts.repos.transcriptIndex;
    if (!idx || fresh.length === 0) return;
    try {
      if (idx.indexedSeq(runId) === fresh[0]!.seq - 1) idx.add(runId, searchRows(fresh), fresh.at(-1)!.seq);
      else this.indexRun(runId);
    } catch (err) {
      this.opts.log?.('transcript search index not updated', { run_id: runId, error: (err as Error).message });
    }
  }

  /** Indexes a run's stored entries the index has not seen (backfill by the gc job, task VM-9); returns them. */
  indexRun(runId: string): number {
    const idx = this.opts.repos.transcriptIndex;
    if (!idx) return 0;
    let after = idx.indexedSeq(runId);
    const last = this.opts.store.lastSeq(runId);
    let n = 0;
    while (after < last) {
      const batch = this.opts.store.read(runId, after, 1000);
      if (batch.length === 0) break;
      idx.add(runId, searchRows(batch), batch.at(-1)!.seq);
      after = batch.at(-1)!.seq;
      n += batch.length;
    }
    // A run with an empty transcript is marked as seen.
    if (n === 0 && last === 0 && idx.indexedSeq(runId) === 0) idx.add(runId, [], 0);
    return n;
  }

  /**
   * Applies today's redaction to a stored transcript and to its search index; true when something changed. Synchronous,
   * so entries of a live run cannot arrive in between.
   */
  redactStored(runId: string): boolean {
    let events = false;
    const changed = this.opts.store.rewrite(runId, (e) => {
      const c = this.clean(e);
      const sameEvents = JSON.stringify(c.events) === JSON.stringify(e.events);
      if (!sameEvents) events = true;
      return sameEvents && c.line === e.line ? e : c;
    });
    if (events) {
      this.activities.delete(runId); // rebuilt from the store
      this.opts.repos.transcriptIndex?.remove(runId);
      this.indexRun(runId);
    }
    return changed;
  }

  /** The highest stored seq of a run (0 = none). */
  lastSeq(runId: string): number {
    return this.opts.store.lastSeq(runId);
  }

  /** Runs whose activity is kept (tests). */
  get trackedActivities(): number {
    return this.activities.size;
  }

  /** Compresses the transcript of a finished run in the background; what fails is left to the retention job. */
  finalize(runId: string): void {
    this.activities.delete(runId);
    this.opts.store.finalizeLater(runId).catch((err: unknown) => {
      this.opts.log?.('transcript not compressed', { run_id: runId, error: (err as Error).message });
    });
  }

  /** The last `entries` transcript entries of a run, oldest first (task 54: generated summaries). */
  tail(runId: string, entries: number): TranscriptEntry[] {
    const last = this.opts.store.lastSeq(runId);
    return this.opts.store.read(runId, Math.max(0, last - entries), entries);
  }

  read(runId: string, opts: { format?: TranscriptFormat; afterSeq?: number; limit?: number } = {}): TranscriptPage {
    if (!this.opts.repos.runs.get(runId)) throw HttpError.notFound('run not found');
    const format = opts.format ?? 'normalized';
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const lastSeq = this.opts.store.lastSeq(runId);
    let after = opts.afterSeq ?? 0;
    const items: TranscriptPage['items'] = [];
    // Normalised pages skip entries without events (provider bookkeeping lines) but still advance the cursor.
    while (items.length < limit) {
      const batch = this.opts.store.read(runId, after, limit);
      if (batch.length === 0) break;
      for (const e of batch) {
        after = e.seq;
        if (format === 'raw') items.push({ seq: e.seq, at: e.at, line: e.line });
        else if (e.events.length > 0) items.push({ seq: e.seq, at: e.at, events: e.events });
        if (items.length >= limit) break;
      }
    }
    return { run_id: runId, format, items, last_seq: lastSeq, next_after_seq: after < lastSeq ? after : null };
  }

  /**
   * Redacts an entry structurally (VM-630): every string of the events and the raw line on its own, never the JSON text
   * of the events — replacing a secret inside serialized JSON broke escapes (a value next to `\"` or inside `\uXXXX`)
   * and the parse threw, which closed the node channel and made the node replay the same entry forever.
   */
  private clean(e: TranscriptEntry): TranscriptEntry {
    const redact = this.opts.redact;
    if (!redact) return e;
    return { ...e, line: redact(e.line), events: redactStrings(e.events, redact) };
  }

  /**
   * {@link clean} that never throws: an entry that cannot be cleaned is stored with its line dropped and one `error`
   * event saying so, and still counts as stored, so the node's ack moves past it (a poison entry must not stop the run's
   * transcript or the node channel). Logged once and reported as one health item per run.
   */
  private cleanSafe(runId: string, run: Run, e: TranscriptEntry): TranscriptEntry {
    try {
      return this.clean(e);
    } catch (err) {
      const reason = (err as Error)?.message ?? String(err);
      this.reportDropped(
        run,
        { seq: e.seq, error: reason },
        `Entry ${e.seq} of run ${runId} could not be redacted (${reason}) and was stored as an error event ` +
          'instead; the rest of the transcript is kept. Please report this as a bug.',
      );
      return {
        seq: e.seq,
        at: e.at,
        line: '',
        events: [{ kind: 'error', message: `transcript entry dropped: ${reason}` }] as TranscriptEntry['events'],
      };
    }
  }

  /** The entry in place of those from seq `from` to the one before `next`, which neither side has any more (VM-2430). */
  private lost(run: Run, from: number, next: TranscriptEntry): TranscriptEntry {
    const to = next.seq - 1;
    const which = from === to ? `entry ${from}` : `entries ${from} to ${to}`;
    this.reportDropped(
      run,
      { seq: from, to },
      `The master could not store ${which} of run ${run.id}, or lost them again: its disk was full, or its machine ` +
        'lost power. What the agent said and used in them is missing; the rest of the transcript is kept. Check the ' +
        "free space of the master's data directory.",
    );
    return {
      seq: from,
      at: next.at,
      line: '',
      events: [{ kind: 'error', message: `transcript ${which} lost: the master could not keep them` }],
    };
  }

  /** Logs and reports a run's first dropped entry. */
  private reportDropped(run: Run, detail: Record<string, unknown>, context: string): void {
    if (this.dropped.has(run.id)) return;
    this.dropped.add(run.id);
    this.opts.log?.('transcript entry dropped', { run_id: run.id, ...detail });
    try {
      this.opts.health?.raise({
        key: `transcript-entry-dropped:${run.id}`,
        title: `Run ${run.id}: a transcript entry could not be stored`,
        context,
        urgency: 'low',
        project_id: run.project_id,
        ...(run.node_id ? { node_id: run.node_id } : {}),
        run_id: run.id,
        oneShot: true,
      });
    } catch {
      // a health item problem must not break ingestion
    }
  }

  private updateRun(run: Run, fresh: readonly TranscriptEntry[]): void {
    const patch: {
      transcript_ref?: string;
      session_ref?: string;
      context_tokens?: number | null;
      context_window?: number;
    } = {};
    const ref = this.opts.store.ref(run.id);
    if (run.transcript_ref !== ref) patch.transcript_ref = ref;
    for (const e of fresh) {
      for (const ev of e.events) {
        const sid = (ev as { kind: string; sessionId?: unknown }).sessionId;
        if (ev.kind === 'session' && typeof sid === 'string' && sid && sid !== run.session_ref) {
          patch.session_ref = sid.slice(0, 200);
        }
        // Current context (task VM-78): the latest call's size; a compaction resets it until the next call reports.
        if (ev.kind === 'context') {
          const c = ev as { tokens?: unknown; window?: unknown };
          if (typeof c.tokens === 'number' && Number.isFinite(c.tokens) && c.tokens >= 0) {
            patch.context_tokens = Math.round(c.tokens);
          }
          if (typeof c.window === 'number' && Number.isFinite(c.window) && c.window > 0) {
            patch.context_window = Math.round(c.window);
          }
        } else if (ev.kind === 'compaction') patch.context_tokens = null;
      }
    }
    // A session that has not reported its window yet starts with the last one known for its account and model.
    if (run.context_window === null && patch.context_window === undefined && run.account_id) {
      const known = this.opts.repos.runs.lastContextWindow(run.account_id, run.model);
      if (known) patch.context_window = known;
    }
    if (Object.keys(patch).length > 0) this.opts.repos.runs.update(run.id, patch);
  }
}

/** Longest text indexed per entry. */
const SEARCH_TEXT_MAX = 20_000;

/** The searchable text of entries (task VM-9): the agent's text and the owner's messages; tool calls stay out. */
export function searchRows(entries: readonly TranscriptEntry[]): { seq: number; text: string }[] {
  const rows: { seq: number; text: string }[] = [];
  for (const e of entries) {
    const parts: string[] = [];
    for (const ev of e.events) {
      const text = (ev as { text?: unknown }).text;
      if ((ev.kind === 'text' || ev.kind === 'owner') && typeof text === 'string' && text.trim()) parts.push(text);
    }
    if (parts.length > 0) rows.push({ seq: e.seq, text: parts.join('\n').slice(0, SEARCH_TEXT_MAX) });
  }
  return rows;
}
