/**
 * The master's own log (task VM-892): pino writes every line to stdout and to this ring too, which keeps the last
 * {@link MASTER_LOG_KEEP_LINES} lines in memory as {@link NodeLogLine}s (`GET /system/logs`, `vibem system logs`). The
 * logger already redacts known secrets; each line read out is redacted again, so a secret added to the vault later is
 * hidden too. Lost on restart: the container's log keeps the full history.
 */
import { Readable } from 'node:stream';
import {
  MASTER_LOG_KEEP_LINES,
  clipNodeLogText,
  logLevelAtLeast,
  type NodeLogLevel,
  type NodeLogLine,
} from '@vibem/shared';

/** Lines `GET /system/logs` returns without `tail`. */
export const MASTER_LOG_DEFAULT_TAIL = 200;

/** Fields of a pino line that the text leaves out (shown as `at` and `level`, or the same on every line). */
const OMIT = new Set(['level', 'time', 'msg', 'svc', 'pid', 'hostname', 'v']);

/** pino's numeric level as one of the log levels (debug and trace count as info). */
function levelOf(n: unknown): NodeLogLevel {
  const v = typeof n === 'number' ? n : 30;
  return v >= 50 ? 'error' : v >= 40 ? 'warn' : 'info';
}

export interface MasterLogRingOptions {
  keep?: number;
  /** Applied to every line read out (the vault's redactor). */
  redact?: (text: string) => string;
  now?: () => number;
}

export class MasterLogRing {
  private readonly lines: NodeLogLine[] = [];
  private seq = 0;
  /** Followers: each new line's sender and its stream (ended by {@link close}). */
  private readonly listeners = new Map<(line: NodeLogLine) => void, Readable>();

  constructor(private readonly opts: MasterLogRingOptions = {}) {}

  /** A pino destination: each write is one JSON line (or several, newline-separated). */
  readonly stream = {
    write: (chunk: string): void => {
      for (const raw of chunk.split('\n')) if (raw.trim()) this.push(raw);
    },
  };

  /** Adds one raw log line (pino JSON; anything else is kept as text). */
  push(raw: string): void {
    let at = new Date((this.opts.now ?? Date.now)()).toISOString();
    let level: NodeLogLevel = 'info';
    let text = raw;
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      if (o && typeof o === 'object' && !Array.isArray(o)) {
        level = levelOf(o.level);
        if (typeof o.time === 'string' || typeof o.time === 'number') {
          const t = new Date(o.time);
          if (Number.isFinite(t.getTime())) at = t.toISOString();
        }
        const rest = Object.fromEntries(Object.entries(o).filter(([k]) => !OMIT.has(k)));
        const msg = typeof o.msg === 'string' ? o.msg : '';
        const extra = Object.keys(rest).length ? JSON.stringify(rest) : '';
        text = [msg, extra].filter(Boolean).join(' ') || raw;
      }
    } catch {
      // A plain text line.
    }
    const line: NodeLogLine = { seq: ++this.seq, at, level, text: clipNodeLogText(text) };
    this.lines.push(line);
    const keep = this.opts.keep ?? MASTER_LOG_KEEP_LINES;
    if (this.lines.length > keep) this.lines.splice(0, this.lines.length - keep);
    for (const send of this.listeners.keys()) send(line);
  }

  /** The last `tail` lines of `level` or worse, oldest first, redacted. */
  tail(tail: number, level?: NodeLogLevel): NodeLogLine[] {
    return this.lines
      .filter((l) => logLevelAtLeast(l.level, level))
      .slice(-tail)
      .map((l) => this.clean(l));
  }

  /** NDJSON lines: the last `tail`, then every new one until the stream is destroyed. */
  follow(tail: number, level?: NodeLogLevel): Readable {
    const out = new Readable({ read() {} });
    const send = (l: NodeLogLine) => {
      if (logLevelAtLeast(l.level, level)) out.push(`${JSON.stringify(this.clean(l))}\n`);
    };
    for (const l of this.tail(tail, level)) out.push(`${JSON.stringify(l)}\n`);
    this.listeners.set(send, out);
    out.on('close', () => this.listeners.delete(send));
    return out;
  }

  /** Ends every follow (the master shuts down): the clients see the stream end instead of a hang. */
  close(): void {
    for (const [send, out] of this.listeners) {
      this.listeners.delete(send);
      out.push(null);
    }
  }

  /** Followers now (tests). */
  get followers(): number {
    return this.listeners.size;
  }

  private clean(l: NodeLogLine): NodeLogLine {
    return this.opts.redact ? { ...l, text: clipNodeLogText(this.opts.redact(l.text)) } : l;
  }
}
