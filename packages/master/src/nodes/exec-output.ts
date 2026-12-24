/**
 * The output of a command on a node or in a test machine (SPEC §17.41): each line is redacted whole, and only then cut
 * for the job log (`out| ` / `err| ` lines) and for the stored tail (VM-2342).
 */
import { NODE_EXEC_LOG_PREFIX, NODE_EXEC_TAIL_MAX } from '@vibem/shared';
import { prefixedLogLines } from '../jobs/service.js';

type Stream = 'stdout' | 'stderr';

/** Output lines of a command; `continues`: the last one goes on in the next call of its stream. */
export type OnExecOutput = (stream: Stream, lines: string[], continues?: boolean) => void;

export class ExecOutput {
  private readonly open: Record<Stream, string> = { stdout: '', stderr: '' };
  private readonly kept: Record<Stream, string> = { stdout: '', stderr: '' };

  constructor(
    private readonly log: (line: string) => void,
    private readonly redact: (text: string) => string,
  ) {}

  readonly add: OnExecOutput = (stream, lines, continues = false) => {
    lines.forEach((line, i) => {
      this.open[stream] += line;
      if (continues && i === lines.length - 1) return;
      this.line(stream, this.open[stream]);
      this.open[stream] = '';
    });
  };

  /** The command ended: a line whose rest never came (a lost connection) is left out, not stored in part. */
  end(): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      if (this.open[stream]) this.line(stream, '… (a long line did not arrive whole)');
      this.open[stream] = '';
    }
  }

  /** The last {@link NODE_EXEC_TAIL_MAX} characters of a stream. */
  tail(stream: Stream): string {
    // Once more over all lines: a value of several lines.
    return this.redact(this.kept[stream]).slice(-NODE_EXEC_TAIL_MAX);
  }

  private line(stream: Stream, raw: string): void {
    const line = this.redact(raw);
    for (const l of prefixedLogLines(NODE_EXEC_LOG_PREFIX[stream], line)) this.log(l);
    // More than the tail is kept, so what a cut leaves of a value of several lines lies before the tail.
    const text = `${this.kept[stream]}${line}\n`;
    this.kept[stream] = text.length > NODE_EXEC_TAIL_MAX * 4 ? text.slice(-NODE_EXEC_TAIL_MAX * 2) : text;
  }
}
