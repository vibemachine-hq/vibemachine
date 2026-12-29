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
  createReadStream,
  createWriteStream,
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
import { pipeline } from 'node:stream/promises';
import { createGzip, gunzipSync, gzipSync } from 'node:zlib';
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
   * {@link finalize} without holding up the caller (VM-3081: compressing a long run's transcript stopped the master).
   * An entry that arrives meanwhile keeps the transcript plain; the retention job compresses it later.
   */
  finalizeLater(runId: string): Promise<boolean>;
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
  finalizeLater(runId: string): Promise<boolean> {
    return Promise.resolve(this.finalize(runId));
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
/** Live transcripts whose line positions are kept (the most recently read or written). */
const INDEXES_KEPT = 50;

/** Where each entry of a transcript starts, so a page parses only its own lines (VM-3081). */
interface LineIndex {
  /** Bytes covered. */
  size: number;
  seqs: number[];
  offsets: number[];
}

/** The line positions of a transcript and a reader of its bytes. */
interface OpenTranscript {
  index: LineIndex;
  bytes: (start: number, end: number) => Buffer;
}

export class FileTranscriptStore implements TranscriptStore {
  /** Last seq per run, read from disk once (the most recently used {@link LAST_SEQ_KEPT} runs, VM-688). */
  private readonly last = new Map<string, number>();
  private readonly indexes = new Map<string, LineIndex>();
  private readonly compressing = new Map<string, Promise<boolean>>();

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

  /** A compressed file being written by {@link finalizeLater}. */
  private part(runId: string): string {
    return `${this.gz(runId)}.part`;
  }

  lastSeq(runId: string): number {
    const known = this.last.get(runId);
    if (known !== undefined) return known;
    const opened = this.open(runId);
    let seq = 0;
    if (opened) {
      const { index } = opened;
      // A last line that is no entry leaves the index; the one before it is next.
      for (let n = index.seqs.length; n > 0 && seq === 0; n--) seq = readEntries(opened, n - 1, n)[0]?.seq ?? 0;
    }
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
    // The index covers a tail that is gone; new lines as long as it would make the index look current (VM-3106).
    if (this.indexes.get(runId)?.size !== size) this.indexes.delete(runId);
    const lines = entries.map((e) => `${JSON.stringify(e)}\n`);
    try {
      this.write(file, lines.join(''), { mode: 0o600 });
    } catch (err) {
      // A full disk takes a part of the text first: whole entries that count as lost, then half a line (VM-2430).
      if (existsSync(file)) truncateSync(file, size);
      throw err;
    }
    boundedSet(this.last, runId, entries.at(-1)!.seq, LAST_SEQ_KEPT);
    const index = this.indexes.get(runId);
    if (index) {
      lines.forEach((line, i) => {
        index.seqs.push(entries[i]!.seq);
        index.offsets.push(index.size);
        index.size += Buffer.byteLength(line);
      });
    }
  }

  read(runId: string, afterSeq: number, limit: number): TranscriptEntry[] {
    const opened = this.open(runId);
    if (!opened) return [];
    const { index } = opened;
    const from = firstAfter(index.seqs, afterSeq);
    const count = Math.max(limit, 0);
    const out: TranscriptEntry[] = [];
    // Lines that turn out to be no entry leave the index: the next ones fill the page.
    while (out.length < count && from + out.length < index.seqs.length) {
      const at = from + out.length;
      for (const e of readEntries(opened, at, Math.min(from + count, index.seqs.length))) out.push(e);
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
    rmSync(this.part(runId), { force: true });
    this.indexes.delete(runId);
    return true;
  }

  finalizeLater(runId: string): Promise<boolean> {
    let work = this.compressing.get(runId);
    if (!work) {
      work = this.compress(runId).finally(() => this.compressing.delete(runId));
      this.compressing.set(runId, work);
    }
    return work;
  }

  private async compress(runId: string): Promise<boolean> {
    const plain = this.plain(runId);
    const before = statSync(plain, { throwIfNoEntry: false });
    if (!before) return false;
    const part = this.part(runId);
    try {
      await pipeline(createReadStream(plain), createGzip(), createWriteStream(part, { mode: 0o600 }));
      // Appended to, redacted, compressed or removed meanwhile: what was read is not the transcript any more.
      const now = statSync(plain, { throwIfNoEntry: false });
      if (!now || now.ino !== before.ino || now.size !== before.size || now.mtimeMs !== before.mtimeMs) return false;
      renameSync(part, this.gz(runId));
      rmSync(plain);
      this.indexes.delete(runId);
      return true;
    } finally {
      rmSync(part, { force: true });
    }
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
    this.indexes.delete(runId);
    return true;
  }

  /** Removes a run's transcript (plain and compressed; project purge, task 452). */
  remove(runId: string): void {
    rmSync(this.plain(runId), { force: true });
    rmSync(this.gz(runId), { force: true });
    rmSync(this.part(runId), { force: true });
    this.last.delete(runId);
    this.indexes.delete(runId);
  }

  ref(runId: string): string {
    return `transcripts/${safe(runId)}.jsonl`;
  }

  private readAll(runId: string): TranscriptEntry[] {
    return this.read(runId, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
  }

  /** A run's transcript; undefined without one. */
  private open(runId: string): OpenTranscript | undefined {
    const plain = this.plain(runId);
    const size = statSync(plain, { throwIfNoEntry: false })?.size;
    if (size === undefined) {
      if (!existsSync(this.gz(runId))) return undefined;
      const all = gunzipSync(readFileSync(this.gz(runId)));
      return { index: scanLines(all), bytes: (start, end) => all.subarray(start, end) };
    }
    let index = this.indexes.get(runId);
    if (index?.size !== size) index = scanLines(readFileSync(plain));
    boundedSet(this.indexes, runId, index, INDEXES_KEPT);
    return { index, bytes: (start, end) => readRange(plain, start, end) };
  }
}

/**
 * Positions of the entries in a transcript's bytes. A torn last line (crash mid-append) is left out; the node replays it
 * (it was never acked), and append() cuts it off first.
 */
function scanLines(data: Buffer): LineIndex {
  const index: LineIndex = { size: data.length, seqs: [], offsets: [] };
  for (let at = 0; at < data.length;) {
    const eol = data.indexOf(NEWLINE, at);
    const end = eol < 0 ? data.length : eol;
    const seq = end > at ? seqOf(data, at, end, eol >= 0) : undefined;
    if (seq !== undefined) {
      index.seqs.push(seq);
      index.offsets.push(at);
    }
    at = end + 1;
  }
  return index;
}

/**
 * The entries at the positions `from` to `to` (exclusive) of the index. A line that does not parse is left out and
 * dropped from the index: half an entry with the replayed one glued to it, as masters before VM-2431 left it after a
 * crash, looks like an entry to {@link seqOf} (VM-3105).
 */
function readEntries({ index, bytes }: OpenTranscript, from: number, to: number): TranscriptEntry[] {
  const { seqs, offsets } = index;
  const start = offsets[from]!;
  const text = bytes(start, offsets[to] ?? index.size);
  const out: TranscriptEntry[] = [];
  const torn = new Set<number>();
  for (let i = from; i < to; i++) {
    // A line that is no entry (a torn one between two entries) belongs to the entry before it: cut at the line break.
    const line = text.subarray(offsets[i]! - start, (offsets[i + 1] ?? index.size) - start);
    const eol = line.indexOf(NEWLINE);
    try {
      out.push(JSON.parse(line.toString('utf8', 0, eol < 0 ? line.length : eol)) as TranscriptEntry);
    } catch {
      torn.add(i);
    }
  }
  if (torn.size > 0) {
    index.seqs = seqs.filter((_, i) => !torn.has(i));
    index.offsets = offsets.filter((_, i) => !torn.has(i));
  }
  return out;
}

/**
 * The seq of the entry in a line, undefined when the line is not one. Whole lines start with it and are not parsed, so
 * a damaged one can still pass (see {@link readEntries}).
 */
function seqOf(data: Buffer, start: number, end: number, whole: boolean): number | undefined {
  if (whole && data[end - 1] === CLOSING_BRACE) {
    const head = /^\{"seq":(\d+),/.exec(data.toString('latin1', start, Math.min(end, start + 32)));
    if (head) return Number(head[1]);
  }
  try {
    const { seq } = JSON.parse(data.toString('utf8', start, end)) as { seq?: unknown };
    return typeof seq === 'number' ? seq : undefined;
  } catch {
    return undefined;
  }
}

/** Position of the first seq after `seq` in an ascending list. */
function firstAfter(seqs: readonly number[], seq: number): number {
  let lo = 0;
  let hi = seqs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (seqs[mid]! <= seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function readRange(file: string, start: number, end: number): Buffer {
  const out = Buffer.alloc(end - start);
  const fd = openSync(file, 'r');
  try {
    let done = 0;
    while (done < out.length) {
      const n = readSync(fd, out, done, out.length - done, start + done);
      if (n === 0) break;
      done += n;
    }
    return out.subarray(0, done);
  } finally {
    closeSync(fd);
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
const CLOSING_BRACE = 0x7d;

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
