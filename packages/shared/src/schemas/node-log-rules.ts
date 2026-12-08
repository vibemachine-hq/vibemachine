/**
 * Zod-free rules of the node log (task VM-470): limits, levels, level detection and the line format, shared by the
 * node, the master, the web and the light CLI entry.
 */

/** First node protocol with the node log (hello/heartbeat `log`, `logs.open.source = node`). */
export const NODE_LOG_PROTOCOL = 36;
/** Lines the node buffers and the master keeps per node. */
export const NODE_LOG_KEEP_LINES = 500;
/** Lines the master keeps of its own log (VM-892, `GET /system/logs`). */
export const MASTER_LOG_KEEP_LINES = 1000;
/** Lines older than this are dropped by the master. */
export const NODE_LOG_KEEP_MS = 24 * 3600_000;
/** Longest kept log line (longer ones are cut with `…`). */
export const NODE_LOG_LINE_MAX = 2000;

export const NODE_LOG_LEVELS = ['error', 'warn', 'info'] as const;
export type NodeLogLevel = (typeof NODE_LOG_LEVELS)[number];

const SEVERITY: Record<NodeLogLevel, number> = { error: 2, warn: 1, info: 0 };

/** Is `level` at least as severe as `min`? */
export function logLevelAtLeast(level: NodeLogLevel, min: NodeLogLevel | undefined): boolean {
  return min === undefined || SEVERITY[level] >= SEVERITY[min];
}

const ERROR_WORDS =
  /\b(error|errors|failed|failure|fails|fatal|panic|exception|cannot|can't|could not|unable|refused|crash(?:ed)?|EACCES|ENOENT|ECONNREFUSED)\b/i;
const WARN_WORDS =
  /\b(warn|warning|deprecated|retry(?:ing)?|timeout|timed out|slow|unreachable|disconnected|lost|skipp(?:ed|ing)|not installed|missing|stale|TEST MODE)\b/i;

/**
 * The level of a free-form node log line: the node writes plain sentences, so words decide (`… failed: …` = error,
 * `disconnected …` = warning); an explicit `error:` / `warn:` / `info:` prefix wins.
 */
export function nodeLogLevel(text: string): NodeLogLevel {
  const explicit = /^\s*\[?(error|err|warn|warning|info)\]?[:\s]/i.exec(text)?.[1]?.toLowerCase();
  if (explicit) return explicit.startsWith('err') ? 'error' : explicit.startsWith('warn') ? 'warn' : 'info';
  if (ERROR_WORDS.test(text)) return 'error';
  if (WARN_WORDS.test(text)) return 'warn';
  return 'info';
}

const ISO_PREFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z)\s+/;

/** Splits the node's `<ISO time> <message>` line; a line without a time keeps `at` undefined. */
export function splitNodeLogLine(raw: string): { at?: string; text: string } {
  const m = ISO_PREFIX.exec(raw);
  return m ? { at: new Date(m[1]!).toISOString(), text: raw.slice(m[0].length) } : { text: raw };
}

/** A line cut to {@link NODE_LOG_LINE_MAX} characters. */
export function clipNodeLogText(text: string): string {
  return text.length > NODE_LOG_LINE_MAX ? `${text.slice(0, NODE_LOG_LINE_MAX - 1)}…` : text;
}

/** `2026-12-02T10:00:00.000Z  WARN   text` — the CLI's and the download's line format. */
export function formatNodeLogLine(line: { at: string; level: NodeLogLevel; text: string }): string {
  return `${line.at}  ${line.level.toUpperCase().padEnd(5)}  ${line.text}`;
}
