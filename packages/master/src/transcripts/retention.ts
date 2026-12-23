/**
 * Transcript retention (SPEC §17.25, task VM-7), applied by the `gc` job. Per project and mode the newest
 * `transcripts.keep_per_mode` finished runs keep their transcripts, and so does every live run (queued, starting,
 * running, idle — an idle controller/chat resumes its provider session) and every run linked to an open task (not
 * done/cancelled). Kept finished transcripts that are still plain JSONL (the master stopped before finalising) are
 * compressed. Every other run's transcript is deleted (`transcript_ref` → null) and the provider session files the
 * platform created for it on its node (the CLI's conversation under the account dir) are deleted by the node
 * (`session_ref` → null once the node confirmed; an offline node is asked again on the next pass). Runs, usage, the
 * run log and events stay.
 */
import type { Provider, RunStatus } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { TranscriptStore } from './store.js';

/** Runs whose session may still continue: their transcript and provider session always stay. */
const LIVE: ReadonlySet<RunStatus> = new Set(['queued', 'starting', 'running', 'idle']);
/** Task statuses that no longer keep a run's transcript. */
const CLOSED = new Set(['done', 'cancelled']);

/** A provider session the platform created on a node, to be deleted there. */
export interface ProviderSession {
  run_id: string;
  account_id: string | null;
  provider: Provider;
  session_id: string;
}

/** Deletes provider session files on a node (`sessions.prune`); resolves to the run ids it handled. */
export interface SessionPruner {
  prune(nodeId: string, sessions: readonly ProviderSession[]): Promise<string[]>;
}

export interface TranscriptRetentionResult {
  /** Transcripts deleted. */
  removed: number;
  /** Runs past the newest N kept because a linked task is open. */
  kept_for_open_tasks: number;
  /** Finished transcripts compressed now (left plain by a master restart). */
  compressed: number;
  /** Provider sessions their node deleted. */
  sessions_pruned: number;
  /** Provider sessions still to delete (node offline, too old or failed): tried again on the next pass. */
  sessions_pending: number;
  /** Runs added to the search index (task VM-9). */
  indexed?: number;
  /** Stored transcripts the one-time redaction pass changed (only on the pass that ran it, VM-2280). */
  redacted?: number;
}

/** Runs indexed for search per gc pass (the rest follow on the next passes). */
const BACKFILL = 500;

export interface TranscriptRetentionOptions {
  repos: Pick<Repositories, 'runs' | 'tasks'> & Partial<Pick<Repositories, 'transcriptIndex'>>;
  store: TranscriptStore;
  /** Indexes runs the search index has not seen yet (task VM-9); called after retention, at most `BACKFILL` runs. */
  backfill?: (runId: string) => number;
  /**
   * One-time pass of today's redaction over the transcripts stored before it (VM-2280): `pending` until `done` was
   * called, which happens once every transcript was handled; otherwise the next gc starts it again.
   */
  redaction?: { pending(): boolean; redact(runId: string): boolean; done(): void };
  sessions?: SessionPruner;
  log?: (msg: string) => void;
}

export class TranscriptRetention {
  constructor(private readonly opts: TranscriptRetentionOptions) {}

  /** One pass; `keep` = transcripts kept per mode per project (null = keep all: only compresses). */
  async gc(keep: number | null): Promise<TranscriptRetentionResult> {
    const { repos, store } = this.opts;
    const result: TranscriptRetentionResult = {
      removed: 0,
      kept_for_open_tasks: 0,
      compressed: 0,
      sessions_pruned: 0,
      sessions_pending: 0,
    };
    const taskOpen = new Map<string, boolean>();
    const open = (id: string): boolean => {
      let v = taskOpen.get(id);
      if (v === undefined) {
        const t = repos.tasks.get(id);
        v = t !== undefined && !CLOSED.has(t.status);
        taskOpen.set(id, v);
      }
      return v;
    };
    // Newest first; the rank counts finished runs per project and mode (live runs are kept on top of N).
    const rank = new Map<string, number>();
    const prune: ProviderSession[] = [];
    const pruneNode = new Map<string, string>();
    for (const run of repos.runs.list()) {
      if (LIVE.has(run.status)) continue;
      const group = `${run.project_id}/${run.mode}`;
      const i = rank.get(group) ?? 0;
      rank.set(group, i + 1);
      let kept = keep === null || i < keep;
      if (!kept && run.task_ids.some(open)) {
        kept = true;
        if (run.transcript_ref !== null) result.kept_for_open_tasks++;
      }
      if (kept) {
        if (run.transcript_ref !== null && store.finalize(run.id)) result.compressed++;
        continue;
      }
      if (run.transcript_ref !== null) {
        store.remove(run.id);
        repos.transcriptIndex?.remove(run.id);
        repos.runs.update(run.id, { transcript_ref: null });
        result.removed++;
      }
      if (run.session_ref !== null && run.node_id !== null) {
        prune.push({
          run_id: run.id,
          account_id: run.account_id,
          provider: run.provider,
          session_id: run.session_ref,
        });
        pruneNode.set(run.id, run.node_id);
      }
    }
    if (prune.length > 0) {
      const byNode = new Map<string, ProviderSession[]>();
      for (const s of prune) {
        const node = pruneNode.get(s.run_id)!;
        byNode.set(node, [...(byNode.get(node) ?? []), s]);
      }
      for (const [node, sessions] of byNode) {
        let done: string[] = [];
        if (this.opts.sessions) {
          try {
            done = await this.opts.sessions.prune(node, sessions);
          } catch (err) {
            this.opts.log?.(`provider sessions on node ${node} not deleted: ${(err as Error).message}`);
          }
        }
        const handled = new Set(done);
        for (const s of sessions) {
          if (!handled.has(s.run_id)) continue;
          repos.runs.update(s.run_id, { session_ref: null });
          result.sessions_pruned++;
        }
        result.sessions_pending += sessions.length - sessions.filter((s) => handled.has(s.run_id)).length;
      }
    }
    const redaction = this.opts.redaction;
    if (redaction?.pending()) {
      result.redacted = 0;
      let failed = 0;
      // Live runs too: an idle controller session can be months old.
      for (const { id } of repos.runs.list().filter((r) => r.transcript_ref !== null)) {
        try {
          if (redaction.redact(id)) result.redacted++;
        } catch (err) {
          failed++;
          this.opts.log?.(`stored transcript of run ${id} not redacted: ${(err as Error).message}`);
        }
        // Let requests through between transcripts.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (failed === 0) redaction.done();
    }
    if (this.opts.backfill && repos.transcriptIndex) {
      result.indexed = 0;
      for (const id of repos.transcriptIndex.unindexed(BACKFILL)) {
        try {
          this.opts.backfill(id);
          result.indexed++;
        } catch (err) {
          this.opts.log?.(`run ${id} not indexed for search: ${(err as Error).message}`);
        }
      }
    }
    return result;
  }
}
