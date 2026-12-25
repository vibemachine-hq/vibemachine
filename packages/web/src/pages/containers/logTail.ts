/** The followed lines of a container log (VM-2640): the newest ones, with the number of the first one kept. */

/** Bounds of what the page keeps, so a chatty container cannot grow it without end. */
export const TAIL_MAX_LINES = 2000;
export const TAIL_MAX_CHARS = 200_000;

export interface LogTail {
  text: string;
  /** Lines dropped from the start so far = the number of the first line of `text`. */
  first: number;
}

export const EMPTY_TAIL: LogTail = { text: '', first: 0 };

/** The lines of a log text; the newline at its end starts no line of its own. */
export function tailLines(text: string): string[] {
  if (!text) return [];
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
}

/** Adds a chunk and drops whole lines from the start over the bounds; one line over them loses its start. */
export function appendTail(t: LogTail, chunk: string): LogTail {
  const text = t.text + chunk;
  const lines = tailLines(text);
  let drop = Math.max(0, lines.length - TAIL_MAX_LINES);
  let cut = 0;
  for (let i = 0; i < drop; i++) cut += lines[i]!.length + 1;
  while (drop < lines.length - 1 && text.length - cut > TAIL_MAX_CHARS) cut += lines[drop++]!.length + 1;
  return { text: text.slice(cut).slice(-TAIL_MAX_CHARS), first: t.first + drop };
}
