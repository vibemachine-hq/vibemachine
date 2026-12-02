/**
 * The node agents' own logs on the master (task VM-470, SPEC §17.42): the lines a node ships on `hello` (also a
 * refused one, so a cordoned node shows why) and with heartbeats are stored once per `(boot, seq)`, redacted with the
 * master's redactor (vault values and token shapes) and pruned to the last {@link NODE_LOG_KEEP_LINES} lines / 24 h
 * per node. A live follow streams the connected node's log over the node channel (`logs.open` with `source: node`) and
 * redacts every line on the way.
 */
import { Transform, type Readable } from 'node:stream';
import {
  NODE_LOG_KEEP_LINES,
  NODE_LOG_KEEP_MS,
  NODE_LOG_LEVELS,
  NodeLogLine,
  clipNodeLogText,
  logLevelAtLeast,
  type NodeLogBatch,
  type NodeLogLevel,
} from '@vibem/shared';
import type { NodeLogRepository } from '../db/index.js';

/** Lines a list or follow shows when the caller gives no `tail`. */
export const NODE_LOG_DEFAULT_TAIL = 200;

export interface NodeLogServiceDeps {
  repo: NodeLogRepository;
  /** Redacts secrets (the master's redactor); identity without it. */
  redact?: (text: string) => string;
  now?: () => number;
}

export class NodeLogService {
  private readonly now: () => number;

  constructor(private readonly deps: NodeLogServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private redact(text: string): string {
    return clipNodeLogText(this.deps.redact ? this.deps.redact(text) : text);
  }

  private notBefore(): string {
    return new Date(this.now() - NODE_LOG_KEEP_MS).toISOString();
  }

  /** Stores the lines of a batch the master has not stored yet; returns how many were new. */
  ingest(nodeId: string, batch: NodeLogBatch): number {
    if (batch.lines.length === 0) return 0;
    const last = this.deps.repo.last(nodeId);
    // The usual case is the same process again: lines up to its newest stored seq are known. A batch of another
    // process (a restarted node's hello, or a late heartbeat of the previous one) is checked line by line.
    const known =
      last && last.boot === batch.boot
        ? (seq: number) => seq <= last.seq
        : (
            (stored: Set<number>) => (seq: number) =>
              stored.has(seq)
          )(this.deps.repo.seqs(nodeId, batch.boot));
    const fresh = batch.lines
      .filter((l) => !known(l.seq))
      .slice(-NODE_LOG_KEEP_LINES)
      .map((l) => ({ ...l, text: this.redact(l.text) }));
    if (fresh.length === 0) return 0;
    this.deps.repo.append(nodeId, batch.boot, fresh, new Date(this.now()).toISOString());
    this.deps.repo.prune(nodeId, NODE_LOG_KEEP_LINES, this.notBefore());
    return fresh.length;
  }

  /** The newest `tail` stored lines (of `level` or worse), oldest first. */
  list(nodeId: string, opts: { tail?: number; level?: NodeLogLevel } = {}): NodeLogLine[] {
    const levels = opts.level ? NODE_LOG_LEVELS.filter((l) => logLevelAtLeast(l, opts.level)) : undefined;
    return this.deps.repo.list(nodeId, {
      tail: Math.min(opts.tail ?? NODE_LOG_DEFAULT_TAIL, NODE_LOG_KEEP_LINES),
      notBefore: this.notBefore(),
      ...(levels ? { levels } : {}),
    });
  }

  /** When the master last stored lines of the node (within the kept window); null = none. */
  receivedAt(nodeId: string): string | null {
    const last = this.deps.repo.last(nodeId);
    return last && last.received_at > this.notBefore() ? last.received_at : null;
  }

  /**
   * The node's NDJSON follow stream as redacted, level-filtered NDJSON `NodeLogLine`s; malformed lines are dropped.
   * Destroying the result destroys the node stream (which stops the follow on the node); a failing node stream (the
   * node disconnected) ends the result.
   */
  redactStream(source: Readable, level?: NodeLogLevel): Readable {
    let rest = '';
    const out = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        const text = rest + chunk.toString('utf8');
        const parts = text.split('\n');
        rest = parts.pop() ?? '';
        // A node never sends lines this long; drop a runaway partial line instead of buffering it.
        if (rest.length > 64 * 1024) rest = '';
        cb(null, parts.map((p) => this.cleanLine(p, level)).join(''));
      },
      flush: (cb) => cb(null, this.cleanLine(rest, level)),
    });
    // The node went away (or stopped the follow): the response ends cleanly with what was relayed.
    source.on('error', () => out.end());
    out.on('close', () => source.destroy());
    return source.pipe(out);
  }

  private cleanLine(raw: string, level: NodeLogLevel | undefined): string {
    if (raw.trim() === '') return '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return '';
    }
    const line = NodeLogLine.safeParse(parsed);
    if (!line.success || !logLevelAtLeast(line.data.level, level)) return '';
    return `${JSON.stringify({ ...line.data, text: this.redact(line.data.text) })}\n`;
  }
}
