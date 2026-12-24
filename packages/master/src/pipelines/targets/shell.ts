/**
 * What the command targets (node, ssh) share (SPEC §17.45.2, task VM-848): the step's command runs with `sh -c` in a
 * small wrapper that gives it a `$VIBEM_OUTPUT` file and, after it ended, prints a random marker line, the file's
 * content and an end marker on stdout. The target splits the output there: what is between the markers is the step's
 * `key=value` outputs, everything else its log. A transport that only returns output (the node's `script.run`) needs nothing else.
 */
import { randomBytes } from 'node:crypto';

/** Another program's message without its final period, for a sentence of ours to follow it (VM-2924: `(publickey).. Fix:`). */
export function unstopped(text: string): string {
  return text.trimEnd().replace(/\.+$/, '');
}

/** A POSIX shell word for any text: `'…'` with embedded quotes closed and escaped. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A marker no step prints by chance. */
export function outputMarker(): string {
  return `__VIBEM_OUTPUT_${randomBytes(12).toString('hex')}__`;
}

/** What the wrapper prints right after the outputs (VM-2370): later text of the transport is not part of them. */
export const outputEndMarker = (marker: string): string => `${marker}end`;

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
    `printf '%s\\n' ${shellQuote(outputEndMarker(marker))}`,
    'rm -f "$VIBEM_OUTPUT"',
    'exit "$vibem_rc"',
    '',
  ].join('\n');
}

/**
 * Splits a step's stdout at the marker line: text before it goes to `log` as it comes (whole lines; a line the
 * command left without a newline before the marker is logged too), text after it up to the end marker is the outputs
 * (all of it when the wrapper was killed before the end marker); what follows the end marker is logged by `end()`.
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
    if (this.captured === null) return '';
    const endMarker = outputEndMarker(this.marker);
    const at = this.captured.indexOf(endMarker);
    if (at < 0) return this.captured;
    const after = this.captured.slice(at + endMarker.length).replace(/^\r?\n/, '');
    this.captured = this.captured.slice(0, at);
    if (after) this.log(after);
    return this.captured;
  }
}

const PIDS_REPORT = /vibem: pids: peak=(?:\d+|-) limit=(?:\d+|max) refused=(\d+)(?:\n|$)/g;
const OOM_REPORT = /vibem: oom-kill: \d+ process\(es\) killed by the OOM killer \(container memory limit\)(?:\n|$)/g;

/**
 * Takes the run image entrypoint's own reports (its last pids and oom-kill line, VM-758/368) out of a container's
 * output (VM-2370). They come on stderr, which the node merges with stdout in order of arrival: they can stand before,
 * inside or after the outputs, also glued to a last value without a newline. `notable` = the lines worth showing: OOM
 * kills, and pids only when the limit refused a process.
 */
export function takeEntrypointReports(output: string): { text: string; notable: string[] } {
  const notable: string[] = [];
  let text = output;
  for (const re of [OOM_REPORT, PIDS_REPORT]) {
    const m = [...text.matchAll(re)].at(-1);
    if (!m) continue;
    text = text.slice(0, m.index) + text.slice(m.index + m[0].length);
    if (m[1] !== '0') notable.push(m[0].trimEnd());
  }
  return { text, notable };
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

/**
 * Session env of a deploy step: a random marker its script prints `<marker> key=value` lines with (VM-1286). They go
 * to the log stream, which reaches the master even when the node kills the step at its timeout, unlike
 * `$VIBEM_OUTPUT` (printed at the end): a deploy records its rollback point there before it changes anything.
 */
export const RECORD_ENV = 'VIBEM_RECORD';

/** Shell function `vibem_record key=value` (nothing without the marker). */
export const RECORD_FN = `vibem_record() { [ -z "$${RECORD_ENV}" ] || printf '%s %s\\n' "$${RECORD_ENV}" "$1"; }`;

/**
 * A step log that keeps the `<marker> key=value` lines out of the log and collects them (VM-1286); everything else is
 * passed on as it comes (a partial line is held back only while it may still become a record line).
 */
export function recordingLog(
  log: (chunk: string) => void,
  marker: string,
): { write(chunk: string): void; end(): void; records: Record<string, string> } {
  const records: Record<string, string> = {};
  const prefix = `${marker} `;
  let held = '';
  const take = (line: string): boolean => {
    if (!line.startsWith(prefix)) return false;
    const kv = line.slice(prefix.length).replace(/\r$/, '');
    const eq = kv.indexOf('=');
    if (eq > 0) records[kv.slice(0, eq)] = kv.slice(eq + 1);
    return true;
  };
  return {
    records,
    write(chunk) {
      const text = held + chunk;
      held = '';
      let out = '';
      let start = 0;
      for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', start)) {
        if (!take(text.slice(start, nl))) out += text.slice(start, nl + 1);
        start = nl + 1;
      }
      const rest = text.slice(start);
      if (rest && (prefix.startsWith(rest) || rest.startsWith(prefix))) held = rest;
      else out += rest;
      if (out) log(out);
    },
    end() {
      if (held && !take(held)) log(held);
      held = '';
    },
  };
}
