/**
 * Transcript ingestion and reads (SPEC §3.3 `run.event`, API.md `GET /runs/:id/transcript`; task 39). The node sends
 * each run's output as entries with consecutive seqs; the master stores the next expected seqs only (duplicates from
 * replays are skipped, a gap stops the batch) and answers with the highest stored seq, which the node uses to trim
 * its spool. Entries are redacted before they are stored. The first `session` event sets the run's `session_ref`
 * (provider session id for resume); every stored batch is published as an ephemeral `run.event` for live views.
 */
import type { Run, RunTranscript, TranscriptEntry } from '@vibem/shared';
import type { EventBus } from '../events/bus.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { UsageService } from '../usage/index.js';
import type { TranscriptStore } from './store.js';

export interface TranscriptServiceOptions {
  repos: Pick<Repositories, 'runs'>;
  store: TranscriptStore;
  events?: EventBus;
  /** Records `usage` events (task 157). */
  usage?: Pick<UsageService, 'record'>;
  /** Redacts secrets (vault values, token patterns) from stored text. */
  redact?: (text: string) => string;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export type TranscriptFormat = 'normalized' | 'raw';

export type TranscriptPage = RunTranscript;

export class TranscriptService {
  constructor(private readonly opts: TranscriptServiceOptions) {}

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
      if (e.seq !== last + 1) break; // gap: the node replays from the ack
      fresh.push(this.clean(e));
      last = e.seq;
    }
    if (fresh.length === 0) return last;
    store.append(runId, fresh);
    this.updateRun(run, fresh);
    if (this.opts.usage) {
      for (const e of fresh) {
        for (const ev of e.events) {
          if (ev.kind === 'usage')
            this.opts.usage.record(run, e.at, ev as unknown as Parameters<UsageService['record']>[2]);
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

  /** Compresses the transcript of a finished run. */
  finalize(runId: string): void {
    this.opts.store.finalize(runId);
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

  private clean(e: TranscriptEntry): TranscriptEntry {
    const redact = this.opts.redact;
    if (!redact) return e;
    return {
      ...e,
      line: redact(e.line),
      events: JSON.parse(redact(JSON.stringify(e.events))) as TranscriptEntry['events'],
    };
  }

  private updateRun(run: Run, fresh: readonly TranscriptEntry[]): void {
    const patch: { transcript_ref?: string; session_ref?: string } = {};
    const ref = this.opts.store.ref(run.id);
    if (run.transcript_ref !== ref) patch.transcript_ref = ref;
    for (const e of fresh) {
      for (const ev of e.events) {
        const sid = (ev as { kind: string; sessionId?: unknown }).sessionId;
        if (ev.kind === 'session' && typeof sid === 'string' && sid && sid !== run.session_ref) {
          patch.session_ref = sid.slice(0, 200);
        }
      }
    }
    if (Object.keys(patch).length > 0) this.opts.repos.runs.update(run.id, patch);
  }
}
