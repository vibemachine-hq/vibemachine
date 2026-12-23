/**
 * On-disk transcript spool of the node (task 39). Every provider output line of a run becomes a `TranscriptEntry`
 * with the next seq, appended to `<dir>/<run id>.jsonl` before it is sent; the master acknowledges the highest seq it
 * stored (`run.ack`, written to `<run id>.ack`). After a reconnect the agent replays every unacknowledged entry, so a
 * master restart or network gap loses nothing, and the master's seq check makes the replay idempotent. A closed run
 * whose entries are all acknowledged is deleted from the spool.
 *
 * Memory is bounded (task VM-592: the steamdeck node agent died of a V8 heap OOM): unacknowledged entries stay in
 * memory only up to {@link SPOOL_MEMORY_BYTES} over all runs — beyond that the oldest live only in the file and are read
 * back by byte offset when the agent sends them ({@link TranscriptSpool.pendingAfter}). In-memory entries are fresh
 * copies (parsed back from their JSON), so they never pin the provider's raw output (a cut line would otherwise keep
 * the whole multi-MB original alive), and long strings in events are cut ({@link EVENT_STRING_MAX}).
 */
import { createReadStream } from 'node:fs';
import { appendFile, chmod, mkdir, open, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TranscriptEntry } from '@vibem/shared';
import { Redactor, TRANSCRIPT_LINE_MAX } from '@vibem/shared/node';

/** Unacknowledged entries kept in memory over all runs; older ones are read back from the files (task VM-592). */
export const SPOOL_MEMORY_BYTES = 16 * 1024 * 1024;
/** Longest string in an entry's events; longer ones (e.g. a Write's file content) are cut (task VM-592). */
export const EVENT_STRING_MAX = 32 * 1024;

interface RunSpool {
  /** Last assigned seq. */
  last: number;
  /** Highest seq the master acknowledged. */
  acked: number;
  /**
   * The newest unacknowledged entries, consecutive, ending at `last`; entries after `acked` and before `mem[0]` live
   * only in the file.
   */
  mem: TranscriptEntry[];
  /** Bytes of `mem` (their JSON lines). */
  memBytes: number;
  /** Seq of the file's first line; `offsets[i]` is where entry `fileFirst + i` starts in the file. */
  fileFirst: number;
  offsets: number[];
  /** Bytes in the file (written or queued). */
  fileBytes: number;
  closed: boolean;
  /** Serialises file writes of the run. */
  chain: Promise<void>;
}

export interface TranscriptSpoolOptions {
  /** In-memory budget for unacknowledged entries (default {@link SPOOL_MEMORY_BYTES}). */
  memoryBytes?: number;
}

export class TranscriptSpool {
  private readonly runs = new Map<string, RunSpool>();
  /** Session secret values per run (memory only): replaced by `[REDACTED]` before an entry is stored (task 214). */
  private readonly secrets = new Map<string, Redactor>();
  /** Memoised first load: concurrent callers await the same read (task 219). */
  private loading: Promise<void> | undefined;
  private readonly budget: number;
  private memTotal = 0;
  /** Where the agent keeps the run reports the master has not confirmed (VM-2286, `ReportStore`). */
  readonly reportDir: string;

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
    opts: TranscriptSpoolOptions = {},
  ) {
    this.budget = opts.memoryBytes ?? SPOOL_MEMORY_BYTES;
    this.reportDir = join(dir, 'reports');
  }

  /** Runs a restarted node re-adopts (VM-1661): their output goes on with the next seq. */
  private readonly reopened = new Set<string>();

  /**
   * A run of the previous node process that this one re-adopts (VM-1661): its spool stays open — no `.closed` marker,
   * not dropped when everything was acknowledged — so its next lines continue its seq instead of starting at 1 (the
   * master would drop those as already stored). Call before the first {@link load}, or right after it.
   */
  reopen(runId: string): void {
    this.reopened.add(runId);
    const run = this.runs.get(runId);
    if (!run?.closed) return;
    run.closed = false;
    void this.enqueue(runId, () => rm(join(this.dir, `${runId}.closed`), { force: true }));
  }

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
      // Streamed: only the offsets stay in memory, the entries are read back when they are sent (task VM-592).
      const file = join(this.dir, name);
      const { first, offsets, bytes } = await scanFile(file);
      if ((await stat(file)).size > bytes) await truncate(file, bytes); // a torn last line (crash mid-append)
      const acked = Number((await readFile(join(this.dir, `${runId}.ack`), 'utf8').catch(() => '0')).trim()) || 0;
      const closed = await readFile(join(this.dir, `${runId}.closed`)).then(
        () => true,
        () => false,
      );
      // Never replace a run created in memory meanwhile (callers await load() first; stay defensive).
      if (this.runs.has(runId)) continue;
      // A session rarely outlives the node process that ran it (task 274): a run left by the previous process gets no
      // more output — it is closed, replayed if the master misses entries, and its files go once everything is acked.
      // A re-adopted one (VM-1661) stays open: its output continues.
      const adopted = this.reopened.has(runId);
      if (adopted && closed) await rm(join(this.dir, `${runId}.closed`), { force: true });
      if (!closed && !adopted) await writeFile(join(this.dir, `${runId}.closed`), '', { mode: 0o600 });
      const last = offsets.length ? first + offsets.length - 1 : 0;
      this.runs.set(runId, {
        last,
        acked: Math.min(acked, last),
        mem: [],
        memBytes: 0,
        fileFirst: offsets.length ? first : 1,
        offsets,
        fileBytes: bytes,
        closed: !adopted,
        chain: Promise.resolve(),
      });
      if (acked >= last && !adopted) await this.drop(runId);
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
    const json = JSON.stringify({
      seq: run.last + 1,
      at: this.now().toISOString(),
      line: cut,
      events: events.slice(0, 64).map((e) => capStrings(clean({ ...e }), EVENT_STRING_MAX)),
    } satisfies TranscriptEntry);
    // A fresh copy: nothing in memory points into the provider's raw output (VM-592).
    const entry = JSON.parse(json) as TranscriptEntry;
    run.last = entry.seq;
    if (run.offsets.length === 0) run.fileFirst = entry.seq;
    run.offsets.push(run.fileBytes);
    const size = Buffer.byteLength(json) + 1;
    run.fileBytes += size;
    run.mem.push(entry);
    run.memBytes += size;
    this.memTotal += size;
    this.evict();
    await this.enqueue(runId, () => appendFile(join(this.dir, `${runId}.jsonl`), `${json}\n`, { mode: 0o600 }));
    return entry;
  }

  /** The master stored everything up to `seq`. */
  async ack(runId: string, seq: number): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || seq <= run.acked) return;
    run.acked = Math.min(seq, run.last);
    let n = 0;
    while (n < run.mem.length && run.mem[n]!.seq <= run.acked) n++;
    if (n > 0) this.forget(run, n);
    if (run.closed && run.acked >= run.last) {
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
    if (run.acked >= run.last) await this.enqueue(runId, () => this.drop(runId));
    else await this.enqueue(runId, () => writeFile(join(this.dir, `${runId}.closed`), '', { mode: 0o600 }));
  }

  /** Runs with unacknowledged entries (for the replay after a reconnect). */
  pendingRunIds(): string[] {
    return [...this.runs].filter(([, r]) => r.acked < r.last).map(([runId]) => runId);
  }

  /**
   * Unacknowledged entries of a run after `afterSeq`, oldest first: at most `maxEntries`, and no more than `maxBytes`
   * (but at least one entry). From memory, else read back from the run's file.
   */
  async pendingAfter(
    runId: string,
    afterSeq: number,
    limits: { maxEntries?: number; maxBytes?: number } = {},
  ): Promise<TranscriptEntry[]> {
    const run = this.runs.get(runId);
    if (!run) return [];
    const from = Math.max(afterSeq, run.acked) + 1;
    if (from > run.last) return [];
    const maxEntries = limits.maxEntries ?? Infinity;
    const maxBytes = limits.maxBytes ?? Infinity;
    const memFirst = run.mem[0]?.seq ?? run.last + 1;
    if (from >= memFirst) {
      const out: TranscriptEntry[] = [];
      let bytes = 0;
      for (let i = from - memFirst; i < run.mem.length && out.length < maxEntries; i++) {
        const seq = run.mem[i]!.seq;
        const size = this.size(run, seq);
        if (out.length > 0 && bytes + size > maxBytes) break;
        out.push(run.mem[i]!);
        bytes += size;
      }
      return out;
    }
    // On disk only (evicted, or left by a previous process): whole lines from the entry's offset.
    let to = from;
    let bytes = this.size(run, from);
    while (to < run.last && to - from + 1 < maxEntries && bytes + this.size(run, to + 1) <= maxBytes) {
      to++;
      bytes += this.size(run, to);
    }
    await run.chain; // every queued append of these entries is on disk
    if (this.runs.get(runId) !== run) return [];
    const start = this.offset(run, from);
    const text = await readRange(join(this.dir, `${runId}.jsonl`), start, this.offset(run, to + 1) - start);
    const out: TranscriptEntry[] = [];
    for (const l of text.split('\n')) {
      if (!l) continue;
      try {
        const e = JSON.parse(l) as TranscriptEntry;
        if (e.seq === from + out.length) out.push(e);
      } catch {
        break;
      }
    }
    return out;
  }

  /** Every unacknowledged entry per run, oldest first (tests and diagnostics: reads evicted entries back). */
  async pendingRuns(): Promise<{ runId: string; entries: TranscriptEntry[] }[]> {
    const out: { runId: string; entries: TranscriptEntry[] }[] = [];
    for (const runId of this.pendingRunIds()) out.push({ runId, entries: await this.pendingAfter(runId, 0) });
    return out;
  }

  /** Bytes of the unacknowledged entries up to `seq` (what the master has been sent but not stored yet). */
  unackedBytes(runId: string, seq: number): number {
    const run = this.runs.get(runId);
    if (!run || seq <= run.acked) return 0;
    return this.offset(run, Math.min(seq, run.last) + 1) - this.offset(run, run.acked + 1);
  }

  /** Bytes of unacknowledged entries held in memory over all runs (bounded by the budget). */
  get memoryBytes(): number {
    return this.memTotal;
  }

  /**
   * A resumed interactive run (task 360): the master already stores its transcript up to `seq`, so numbering continues
   * after it (the spool forgot the run when its previous session ended) and the run is open again.
   */
  async continueFrom(runId: string, seq: number): Promise<void> {
    await this.load();
    const run = this.run(runId);
    run.closed = false;
    if (seq > run.last) {
      // The master has more than this spool (it forgot the run when its previous session ended): numbering continues
      // after `seq` in a fresh file — older lines must not precede a seq gap in it.
      this.forget(run, run.mem.length);
      run.last = seq;
      run.acked = seq;
      run.fileFirst = seq + 1;
      run.offsets = [];
      run.fileBytes = 0;
      await this.enqueue(runId, () => rm(join(this.dir, `${runId}.jsonl`), { force: true }));
    } else {
      run.acked = Math.max(run.acked, seq);
      let n = 0;
      while (n < run.mem.length && run.mem[n]!.seq <= run.acked) n++;
      if (n > 0) this.forget(run, n);
    }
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
      run = {
        last: 0,
        acked: 0,
        mem: [],
        memBytes: 0,
        fileFirst: 1,
        offsets: [],
        fileBytes: 0,
        closed: false,
        chain: Promise.resolve(),
      };
      this.runs.set(runId, run);
    }
    return run;
  }

  /** File offset where entry `seq` starts (the file's end after the last entry). */
  private offset(run: RunSpool, seq: number): number {
    const i = seq - run.fileFirst;
    if (i <= 0) return run.offsets[0] ?? run.fileBytes;
    return i < run.offsets.length ? run.offsets[i]! : run.fileBytes;
  }

  private size(run: RunSpool, seq: number): number {
    return this.offset(run, seq + 1) - this.offset(run, seq);
  }

  /** Drops the `n` oldest in-memory entries of a run (acknowledged, or evicted to the file). */
  private forget(run: RunSpool, n: number): void {
    let bytes = 0;
    for (let i = 0; i < n; i++) bytes += this.size(run, run.mem[i]!.seq);
    run.mem.splice(0, n);
    run.memBytes -= bytes;
    this.memTotal -= bytes;
  }

  /** Over budget: the oldest in-memory entries of the biggest runs go (they stay in the files). */
  private evict(): void {
    if (this.memTotal <= this.budget) return;
    const target = this.budget * 0.75;
    while (this.memTotal > target) {
      let biggest: RunSpool | undefined;
      for (const r of this.runs.values()) if (r.mem.length && (!biggest || r.memBytes > biggest.memBytes)) biggest = r;
      if (!biggest) return;
      let n = 0;
      let freed = 0;
      while (n < biggest.mem.length && (freed < biggest.memBytes / 2 || n === 0) && this.memTotal - freed > target) {
        freed += this.size(biggest, biggest.mem[n]!.seq);
        n++;
      }
      this.forget(biggest, n);
    }
  }

  private enqueue(runId: string, fn: () => Promise<unknown>): Promise<void> {
    const run = this.runs.get(runId);
    const next = (run?.chain ?? Promise.resolve()).then(fn).then(() => undefined);
    if (run) run.chain = next.catch(() => undefined);
    return next;
  }

  private async drop(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (run) this.forget(run, run.mem.length);
    this.runs.delete(runId);
    for (const ext of ['jsonl', 'ack', 'closed']) await rm(join(this.dir, `${runId}.${ext}`), { force: true });
  }
}

/** Strings longer than `max` in a JSON-like value are cut (a copy; the input is not changed). */
export function capStrings<T>(value: T, max: number): T {
  if (typeof value === 'string') return (value.length > max ? `${value.slice(0, max)}…` : value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => capStrings(v, max)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = capStrings(v, max);
    return out as T;
  }
  return value;
}

/**
 * The valid prefix of a spool file: its first seq, where each entry starts, and its length in bytes. A torn line (a
 * crash mid-append: no newline at the end of the file, or not JSON) and everything after a seq gap are not part of it.
 */
async function scanFile(file: string): Promise<{ first: number; offsets: number[]; bytes: number }> {
  const offsets: number[] = [];
  let first = 0;
  let pos = 0;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      let seq: unknown;
      try {
        seq = (JSON.parse(line) as { seq?: unknown }).seq;
      } catch {
        break;
      }
      if (typeof seq !== 'number' || (offsets.length > 0 && seq !== first + offsets.length)) break;
      if (offsets.length === 0) first = seq;
      offsets.push(pos);
      pos += Buffer.byteLength(line) + 1;
    }
  } finally {
    rl.close();
  }
  // The last line counts only with its newline: without it the write may have been cut short.
  if (pos > (await stat(file)).size) pos = offsets.pop() ?? 0;
  return { first, offsets, bytes: pos };
}

/** `length` bytes of a file from `start`, as UTF-8. */
async function readRange(file: string, start: number, length: number): Promise<string> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, length));
    let read = 0;
    while (read < buf.length) {
      const { bytesRead } = await fh.read(buf, read, buf.length - read, start + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return buf.subarray(0, read).toString('utf8');
  } finally {
    await fh.close();
  }
}
