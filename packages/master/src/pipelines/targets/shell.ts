/**
 * What the command targets (node, ssh) share (SPEC §17.45.2, task VM-848): the step's command runs with `sh -c` in a
 * small wrapper that gives it a `$VIBEM_OUTPUT` file and, after it ended, prints a random marker line and the file's
 * content on stdout. The target splits the output there: what comes before is the step's log, what comes after its
 * `key=value` outputs. A transport that only returns output (the node's `script.run`) needs nothing else.
 */
import { randomBytes } from 'node:crypto';

/** A POSIX shell word for any text: `'…'` with embedded quotes closed and escaped. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A marker no step prints by chance. */
export function outputMarker(): string {
  return `__VIBEM_OUTPUT_${randomBytes(12).toString('hex')}__`;
}

/** `export NAME='value'` lines (names are checked: only valid shell names pass). */
export function exportPreamble(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}=${shellQuote(v)}\n`)
    .join('');
}

/**
 * The wrapper script: `run` is the shell text that runs the step's command (`sh -c '<command>'`, or one that reads it
 * from a variable); the wrapper's exit is the command's.
 */
export function wrapCommand(run: string, marker: string): string {
  return [
    'VIBEM_OUTPUT="$(mktemp 2>/dev/null || echo /tmp/vibem-output-$$)" || exit 1',
    ': > "$VIBEM_OUTPUT"',
    'export VIBEM_OUTPUT',
    run,
    'vibem_rc=$?',
    `printf '%s\\n' ${shellQuote(marker)}`,
    'cat "$VIBEM_OUTPUT" 2>/dev/null',
    'rm -f "$VIBEM_OUTPUT"',
    'exit "$vibem_rc"',
    '',
  ].join('\n');
}

/**
 * Splits a step's stdout at the marker line: text before it goes to `log` as it comes (whole lines; a line the
 * command left without a newline before the marker is logged too), text after it is the outputs.
 */
export class MarkerSplitter {
  private pending = '';
  private captured: string | null = null;

  constructor(
    private readonly marker: string,
    private readonly log: (text: string) => void,
  ) {}

  /** Whether the marker came (the wrapper ran to its end). */
  get done(): boolean {
    return this.captured !== null;
  }

  write(chunk: string): void {
    if (this.captured !== null) {
      this.captured += chunk;
      return;
    }
    this.pending += chunk;
    for (;;) {
      const nl = this.pending.indexOf('\n');
      if (nl < 0) break;
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      if (line.endsWith(this.marker)) {
        const before = line.slice(0, -this.marker.length);
        if (before) this.log(`${before}\n`);
        this.captured = this.pending;
        this.pending = '';
        return;
      }
      this.log(`${line}\n`);
    }
  }

  /** The outputs text (`''` when the marker never came); flushes a last partial line to the log. */
  end(): string {
    if (this.captured === null && this.pending) {
      this.log(this.pending);
      this.pending = '';
    }
    return this.captured ?? '';
  }
}

/** `key=value` lines of an outputs text as a map (the last value of a key wins); other lines are skipped. */
export function parseOutputsText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).replace(/\r$/, '');
  }
  return out;
}
