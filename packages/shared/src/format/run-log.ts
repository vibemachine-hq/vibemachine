/**
 * Plain-text form of a run's system log (task VM-54): the download on the run page, `vibem run log --system` and
 * `GET /runs/:id/log?format=text` print the same lines. Zod-free (part of `@vibem/shared/light`).
 */
import type { RunLogEntry } from '../schemas/run.js';

/** `450 ms`, `1.5 s`, `2 min 5 s`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** One entry as text lines: the step line, its output (`    | `) and its hint. */
export function runLogEntryLines(e: RunLogEntry): string[] {
  const dur = e.duration_ms !== null ? ` (${formatDuration(e.duration_ms)})` : '';
  const lines = [`${e.at}  ${`${e.step} ${e.state}${dur}`.padEnd(28)}${e.detail ? `  ${e.detail}` : ''}`.trimEnd()];
  if (e.output) for (const l of e.output.split('\n')) lines.push(`    | ${l}`);
  if (e.hint) lines.push(`    hint: ${e.hint}`);
  return lines;
}

/** The whole log as text (newline-terminated; empty when there are no entries). */
export function runLogText(entries: readonly RunLogEntry[]): string {
  const lines = entries.flatMap(runLogEntryLines);
  return lines.join('\n') + (lines.length ? '\n' : '');
}
