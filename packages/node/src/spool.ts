/**
 * On-disk transcript spool of the node (task 39). Every provider output line of a run becomes a `TranscriptEntry`
 * with the next seq, appended to `<dir>/<run id>.jsonl` before it is sent; the master acknowledges the highest seq it
 * stored (`run.ack`, written to `<run id>.ack`). After a reconnect the agent replays every unacknowledged entry, so a
 * master restart or network gap loses nothing, and the master's seq check makes the replay idempotent. A closed run
 * whose entries are all acknowledged is deleted from the spool.
 */
import { appendFile, chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Redactor, TRANSCRIPT_LINE_MAX, type TranscriptEntry } from '@vibem/shared';

interface RunSpool {
  /** Last assigned seq. */
  last: number;
  /** Highest seq the master acknowledged. */
  acked: number;
  /** Entries after `acked`, oldest first. */
  pending: TranscriptEntry[];
  closed: boolean;
  /** Serialises file writes of the run. */
  chain: Promise<void>;
}

export class TranscriptSpool {
  private readonly runs = new Map<string, RunSpool>();
  /** Session secret values per run (memory only): replaced by `[REDACTED]` before an entry is stored (task 214). */
  private readonly secrets = new Map<string, Redactor>();
  /** Memoised first load: concurrent callers await the same read (task 219). */
  private loading: Promise<void> | undefined;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Reads what a previous node process left (unacknowledged entries survive a node restart). */
  load(): Promise<void> {
    this.loading ??= this.readDisk().catch((err: unknown) => {
      this.loading = undefined; // a failed read may be retried
      throw err;
    });
    return this.loading;
  }

  private async readDisk(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Spool files hold unredacted provider output: a pre-existing dir is tightened, files are written 0600 (G13).
    await chmod(this.dir, 0o700);
    for (const name of await readdir(this.dir)) {
      if (/\.(?:jsonl|ack|closed)$/.test(name)) await chmod(join(this.dir, name), 0o600).catch(() => undefined);
    }
    for (const name of await readdir(this.dir)) {
      const m = /^([0-9A-Z]{26})\.jsonl$/.exec(name);
      if (!m) continue;
      const runId = m[1]!;
      const entries = parseLines(await readFile(join(this.dir, name), 'utf8'));
      const acked = Number((await readFile(join(this.dir, `${runId}.ack`), 'utf8').catch(() => '0')).trim()) || 0;
      const closed = await readFile(join(this.dir, `${runId}.closed`)).then(
        () => true,
        () => false,
      );
      // Never replace a run created in memory meanwhile (callers await load() first; stay defensive).
      if (this.runs.has(runId)) continue;
      // No session outlives the node process that ran it (task 274): a run left by the previous process gets no more
      // output — it is closed, replayed if the master misses entries, and its files go once everything is acked.
      if (!closed) await writeFile(join(this.dir, `${runId}.closed`), '', { mode: 0o600 });
      this.runs.set(runId, {
        last: entries.at(-1)?.seq ?? 0,
        acked,
        pending: entries.filter((e) => e.seq > acked),
        closed: true,
        chain: Promise.resolve(),
      });
      if (acked >= (entries.at(-1)?.seq ?? 0)) await this.drop(runId);
    }
  }

  /** Registers the session secret values of a run; later lines and events of the run have them redacted. */
  setSecrets(runId: string, values: readonly string[]): void {
    const r = this.secrets.get(runId) ?? new Redactor();
    for (const v of values) r.addSecret(v);
    this.secrets.set(runId, r);
  }

  /** Appends one output line with its normalised events; resolves with the stored entry. */
  async append(
    runId: string,
    line: string,
    events: readonly { kind: string; [k: string]: unknown }[],
  ): Promise<TranscriptEntry> {
    await this.load();
    const run = this.run(runId);
    // Exact secret values only (≥ 4 chars, like the vault redactor): patterns are the master's job on ingest.
    const redactor = this.secrets.get(runId);
    const clean = <T>(v: T): T => (redactor ? redactor.redactValues(v, 4) : v);
    const redacted = clean(line); // before the cut: a secret across the limit must not leave a prefix behind
    const cut = redacted.length > TRANSCRIPT_LINE_MAX ? redacted.slice(0, TRANSCRIPT_LINE_MAX) : redacted;
    const entry: TranscriptEntry = {
      seq: ++run.last,
      at: this.now().toISOString(),
      line: cut,
      events: events.slice(0, 64).map((e) => clean({ ...e })),
    };
    run.pending.push(entry);
    await this.enqueue(runId, () =>
      appendFile(join(this.dir, `${runId}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 }),
    );
    return entry;
  }

  /** The master stored everything up to `seq`. */
  async ack(runId: string, seq: number): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || seq <= run.acked) return;
    run.acked = Math.min(seq, run.last);
    run.pending = run.pending.filter((e) => e.seq > run.acked);
    if (run.closed && run.pending.length === 0) {
      await this.enqueue(runId, () => this.drop(runId));
      return;
    }
    await this.enqueue(runId, () => writeFile(join(this.dir, `${runId}.ack`), `${run.acked}\n`, { mode: 0o600 }));
  }

  /** No more output for the run; its files go once the master acknowledged everything. */
  async close(runId: string): Promise<void> {
    await this.load();
    const run = this.run(runId);
    run.closed = true;
    this.secrets.delete(runId); // the session is over: no more output to redact
    if (run.pending.length === 0) await this.enqueue(runId, () => this.drop(runId));
    else await this.enqueue(runId, () => writeFile(join(this.dir, `${runId}.closed`), '', { mode: 0o600 }));
  }

  /** Unacknowledged entries per run, oldest first (for the replay after a reconnect). */
  pendingRuns(): { runId: string; entries: TranscriptEntry[] }[] {
    return [...this.runs]
      .filter(([, r]) => r.pending.length > 0)
      .map(([runId, r]) => ({ runId, entries: [...r.pending] }));
  }

  /**
   * A resumed interactive run (task 360): the master already stores its transcript up to `seq`, so numbering continues
   * after it (the spool forgot the run when its previous session ended) and the run is open again.
   */
  async continueFrom(runId: string, seq: number): Promise<void> {
    await this.load();
    const run = this.run(runId);
    run.closed = false;
    run.last = Math.max(run.last, seq);
    run.acked = Math.max(run.acked, Math.min(seq, run.last));
    run.pending = run.pending.filter((e) => e.seq > run.acked);
    await this.enqueue(runId, () => rm(join(this.dir, `${runId}.closed`), { force: true }));
  }

  /** Last seq assigned for a run (0 = none). */
  lastSeq(runId: string): number {
    return this.runs.get(runId)?.last ?? 0;
  }

  private run(runId: string): RunSpool {
    if (!/^[0-9A-Z]{26}$/.test(runId)) throw new Error(`invalid run id: ${runId}`);
    let run = this.runs.get(runId);
    if (!run) {
      run = { last: 0, acked: 0, pending: [], closed: false, chain: Promise.resolve() };
      this.runs.set(runId, run);
    }
    return run;
  }

  private enqueue(runId: string, fn: () => Promise<unknown>): Promise<void> {
    const run = this.runs.get(runId);
    const next = (run?.chain ?? Promise.resolve()).then(fn).then(() => undefined);
    if (run) run.chain = next.catch(() => undefined);
    return next;
  }

  private async drop(runId: string): Promise<void> {
    this.runs.delete(runId);
    for (const ext of ['jsonl', 'ack', 'closed']) await rm(join(this.dir, `${runId}.${ext}`), { force: true });
  }
}

function parseLines(text: string): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as TranscriptEntry;
      // A torn last line (crash mid-append) is dropped; seqs stay consecutive.
      if (typeof e.seq === 'number' && e.seq === (out.at(-1)?.seq ?? e.seq - 1) + 1) out.push(e);
    } catch {
      // skip
    }
  }
  return out;
}
