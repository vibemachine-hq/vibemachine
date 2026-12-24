/**
 * Transcript storage (SPEC §2 data volume, task 39): one JSONL file of `TranscriptEntry`s per run,
 * `<dir>/<run id>.jsonl` while the run is live, gzip-compressed to `<run id>.jsonl.gz` when it is finalised. Writes
 * are synchronous appends (called from the node channel handler, in order). Entries are stored once per seq, in
 * ascending order; the service writes one entry in place of seqs that were lost (VM-2430).
 */
import { boundedSet } from '../bounded-map.js';
import { ensurePrivateDir } from '../fs-private.js';
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { TranscriptEntry } from '@vibem/shared';

export interface TranscriptStore {
  /** Highest stored seq of a run (0 = none). */
  lastSeq(runId: string): number;
  /** Appends entries (all after `lastSeq`, ascending); all of them, or none when it throws. */
  append(runId: string, entries: readonly TranscriptEntry[]): void;
  /** Entries with `seq > afterSeq`, oldest first, at most `limit`. */
  read(runId: string, afterSeq: number, limit: number): TranscriptEntry[];
  /**
   * Compresses a finished run's transcript (no more appends expected; a late append reopens it). True when it
   * compressed something (false: already compressed or none).
   */
  finalize(runId: string): boolean;
  /**
   * Replaces every stored entry by `map(entry)` (same seqs); `map` returns the entry itself when it stays. True when
   * something changed; an unchanged transcript is not written.
   */
  rewrite(runId: string, map: (entry: TranscriptEntry) => TranscriptEntry): boolean;
  /** Removes a run's transcript (project purge, task 452). */
  remove(runId: string): void;
  /** Reference stored on the run (`transcript_ref`). */
  ref(runId: string): string;
}

export class MemoryTranscriptStore implements TranscriptStore {
  private readonly runs = new Map<string, TranscriptEntry[]>();
  readonly finalized = new Set<string>();

  lastSeq(runId: string): number {
    return this.runs.get(runId)?.at(-1)?.seq ?? 0;
  }
  append(runId: string, entries: readonly TranscriptEntry[]): void {
    const list = this.runs.get(runId) ?? [];
    list.push(...entries);
    this.runs.set(runId, list);
    this.finalized.delete(runId);
  }
  read(runId: string, afterSeq: number, limit: number): TranscriptEntry[] {
    return (this.runs.get(runId) ?? []).filter((e) => e.seq > afterSeq).slice(0, limit);
  }
  finalize(runId: string): boolean {
    if (this.finalized.has(runId) || !this.runs.has(runId)) return false;
    this.finalized.add(runId);
    return true;
  }
  rewrite(runId: string, map: (entry: TranscriptEntry) => TranscriptEntry): boolean {
    const before = this.runs.get(runId) ?? [];
    const after = before.map(map);
    if (after.every((e, i) => e === before[i])) return false;
    this.runs.set(runId, after);
    return true;
  }
  remove(runId: string): void {
    this.runs.delete(runId);
    this.finalized.delete(runId);
  }
  ref(runId: string): string {
    return `memory:${runId}`;
  }
}

/** Runs whose last seq is cached; live runs append all the time and stay in. */
const LAST_SEQ_KEPT = 1000;

export class FileTranscriptStore implements TranscriptStore {
  /** Last seq per run, read from disk once (the most recently used {@link LAST_SEQ_KEPT} runs, VM-688). */
  private readonly last = new Map<string, number>();

  constructor(
    private readonly dir: string,
    /** Appends text to a file (tests: a full disk). */
    private readonly write: (file: string, text: string, opts: { mode: number }) => void = appendFileSync,
  ) {
    ensurePrivateDir(dir);
  }

  private plain(runId: string): string {
    return join(this.dir, `${safe(runId)}.jsonl`);
  }
  private gz(runId: string): string {
    return `${this.plain(runId)}.gz`;
  }

  lastSeq(runId: string): number {
    const known = this.last.get(runId);
    if (known !== undefined) return known;
    const all = this.readAll(runId);
    const seq = all.at(-1)?.seq ?? 0;
    boundedSet(this.last, runId, seq, LAST_SEQ_KEPT);
    return seq;
  }

  append(runId: string, entries: readonly TranscriptEntry[]): void {
    if (entries.length === 0) return;
    // A finalised transcript that gets more entries (late replay) is reopened as plain JSONL.
    if (existsSync(this.gz(runId)) && !existsSync(this.plain(runId))) {
      const tmp = `${this.plain(runId)}.tmp`;
      writeFileSync(tmp, gunzipSync(readFileSync(this.gz(runId))), { mode: 0o600 });
      renameSync(tmp, this.plain(runId));
      rmSync(this.gz(runId));
    }
    const file = this.plain(runId);
    const size = repairTail(file);
    try {
      this.write(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), { mode: 0o600 });
    } catch (err) {
      // A full disk takes a part of the text first: whole entries that count as lost, then half a line (VM-2430).
      if (existsSync(file)) truncateSync(file, size);
      throw err;
    }
    boundedSet(this.last, runId, entries.at(-1)!.seq, LAST_SEQ_KEPT);
  }

  read(runId: string, afterSeq: number, limit: number): TranscriptEntry[] {
    const out: TranscriptEntry[] = [];
    for (const e of this.readAll(runId)) {
      if (e.seq <= afterSeq) continue;
      out.push(e);
      if (out.length >= limit) break;
    }
    return out;
  }

  finalize(runId: string): boolean {
    const plain = this.plain(runId);
    if (!existsSync(plain)) return false;
    const tmp = `${this.gz(runId)}.tmp`;
    writeFileSync(tmp, gzipSync(readFileSync(plain)), { mode: 0o600 });
    renameSync(tmp, this.gz(runId));
    rmSync(plain);
    return true;
  }

  rewrite(runId: string, map: (entry: TranscriptEntry) => TranscriptEntry): boolean {
    const before = this.readAll(runId);
    const after = before.map(map);
    if (after.every((e, i) => e === before[i])) return false;
    // The file readAll() used; replaced in one step, so a crash leaves the old or the new transcript.
    const plain = existsSync(this.plain(runId));
    const file = plain ? this.plain(runId) : this.gz(runId);
    const text = after.map((e) => `${JSON.stringify(e)}\n`).join('');
    writeFileSync(`${file}.tmp`, plain ? text : gzipSync(text), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    return true;
  }

  /** Removes a run's transcript (plain and compressed; project purge, task 452). */
  remove(runId: string): void {
    rmSync(this.plain(runId), { force: true });
    rmSync(this.gz(runId), { force: true });
    this.last.delete(runId);
  }

  ref(runId: string): string {
    return `transcripts/${safe(runId)}.jsonl`;
  }

  private readAll(runId: string): TranscriptEntry[] {
    let text: string;
    if (existsSync(this.plain(runId))) text = readFileSync(this.plain(runId), 'utf8');
    else if (existsSync(this.gz(runId))) text = gunzipSync(readFileSync(this.gz(runId))).toString('utf8');
    else return [];
    const out: TranscriptEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as TranscriptEntry);
      } catch {
        // A torn last line (crash mid-append) is skipped; the node replays it (it was never acked), and append()
        // cuts it off first.
      }
    }
    return out;
  }
}

/**
 * Makes a transcript file end in a line break before the next append and returns its size (0 = no file). A line torn by
 * a crash is cut off, else the replayed entry would be glued to it (VM-2431). A last entry that lost only its line
 * break is readable and counts in `lastSeq` (the node does not send it again): it gets the line break.
 */
function repairTail(file: string): number {
  const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0 || lastByte(file, size) === NEWLINE) return size;
  const data = readFileSync(file);
  const end = data.lastIndexOf(NEWLINE) + 1;
  try {
    JSON.parse(data.toString('utf8', end));
  } catch {
    truncateSync(file, end);
    return end;
  }
  appendFileSync(file, '\n');
  return size + 1;
}

const NEWLINE = 0x0a;

function lastByte(file: string, size: number): number | undefined {
  const fd = openSync(file, 'r');
  try {
    const byte = Buffer.alloc(1);
    readSync(fd, byte, 0, 1, size - 1);
    return byte[0];
  } finally {
    closeSync(fd);
  }
}

function safe(runId: string): string {
  if (!/^[0-9A-Za-z]{26}$/.test(runId)) throw new Error(`invalid run id: ${runId}`);
  return runId.toUpperCase();
}
