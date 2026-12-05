/**
 * The node agent's own log (task VM-470, SPEC §17.43): every line the node writes to stderr also goes into a rolling
 * buffer (the last {@link NODE_LOG_KEEP_LINES} lines), redacted (token shapes and the node's own token). The agent ships
 * the buffer on `hello` and the new lines with heartbeats, and follows it live for `logs.open` with `source: node`
 * (NDJSON `NodeLogLine`s).
 */
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NodeLogBatch, NodeLogLine } from '@vibem/shared';
import { NODE_LOG_KEEP_LINES, Redactor, clipNodeLogText, nodeLogLevel, splitNodeLogLine } from '@vibem/shared/node';

export interface NodeLogBufferOptions {
  /** Lines kept (default {@link NODE_LOG_KEEP_LINES}). */
  max?: number;
  now?: () => number;
  /** Exact values never shown (the node token); token patterns are always redacted. */
  secrets?: readonly string[];
  /** Process id (default random). */
  boot?: string;
}

/** Most bytes a live follower may have unread before it is ended (a stuck master must not grow the node's memory). */
const FOLLOW_HIGH_WATER = 1024 * 1024;

export class NodeLogBuffer {
  readonly boot: string;
  private readonly lines: NodeLogLine[] = [];
  private seq = 0;
  private readonly max: number;
  private readonly now: () => number;
  private readonly redactor = new Redactor();
  private readonly followers = new Set<(line: NodeLogLine) => void>();

  constructor(opts: NodeLogBufferOptions = {}) {
    this.boot = opts.boot ?? randomBytes(8).toString('hex');
    this.max = opts.max ?? NODE_LOG_KEEP_LINES;
    this.now = opts.now ?? Date.now;
    for (const s of opts.secrets ?? []) this.redactor.addSecret(s);
  }

  /** Registers another secret value (e.g. a fresh node token). */
  addSecret(value: string): void {
    this.redactor.addSecret(value);
  }

  /** Records one written line (`<ISO time> <message>` or plain); multi-line text becomes several lines. */
  push(raw: string): void {
    for (const part of raw.split('\n')) {
      if (part.trim() === '') continue;
      const { at, text } = splitNodeLogLine(part.replace(/\r$/, ''));
      const clean = clipNodeLogText(this.redactor.redactString(text));
      const line: NodeLogLine = {
        seq: ++this.seq,
        at: at ?? new Date(this.now()).toISOString(),
        level: nodeLogLevel(clean),
        text: clean,
      };
      this.lines.push(line);
      if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
      for (const f of this.followers) f(line);
    }
  }

  /** The lines after `afterSeq` (all kept ones by default), oldest first. */
  batch(afterSeq = 0): NodeLogBatch {
    return { boot: this.boot, lines: this.lines.filter((l) => l.seq > afterSeq) };
  }

  /** The seq of the newest line (0 = none yet). */
  get lastSeq(): number {
    return this.seq;
  }

  /**
   * A live follow: the last `tail` lines, then every new one, as NDJSON. Destroying the stream ends the follow; a
   * reader that falls more than 1 MB behind is ended with an error.
   */
  follow(tail: number): Readable {
    const out = new Readable({ read: () => undefined, highWaterMark: 64 * 1024 });
    const write = (line: NodeLogLine) => {
      out.push(`${JSON.stringify(line)}\n`);
      if (out.readableLength > FOLLOW_HIGH_WATER) out.destroy(new Error('the node log follower fell behind'));
    };
    for (const line of tail > 0 ? this.lines.slice(-tail) : []) write(line);
    this.followers.add(write);
    out.once('close', () => this.followers.delete(write));
    return out;
  }

  /** Live followers (tests). */
  get followerCount(): number {
    return this.followers.size;
  }
}
