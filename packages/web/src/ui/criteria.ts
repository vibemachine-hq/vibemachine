/**
 * Acceptance criteria in a text field (VM-2687): one per line; a line indented by two spaces (or a tab) continues the
 * criterion above it, so criteria with sub points survive an edit.
 */
const CONTINUES = /^(?: {2}|\t)/;

export function criteriaText(criteria: readonly string[]): string {
  return criteria
    .map((c) =>
      c
        .trim()
        .split(/\r?\n/)
        .map((l, i) => (i > 0 && l.trim() ? `  ${l}` : l).trimEnd())
        .join('\n'),
    )
    .join('\n');
}

export function parseCriteria(text: string): string[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd());
  // A list pasted with an indent of its own: only what is indented further continues a line.
  const indents = lines.filter(Boolean).map((l) => /^\s*/.exec(l)![0].length);
  const common = indents.length ? Math.min(...indents) : 0;
  const out: string[][] = [];
  let blank = 0;
  for (const line of lines) {
    const l = line.slice(common);
    if (!l) {
      blank++;
      continue;
    }
    const last = out.at(-1);
    if (last && CONTINUES.test(l)) last.push(...Array<string>(blank).fill(''), l.replace(CONTINUES, ''));
    else out.push([l.trim()]);
    blank = 0;
  }
  return out.map((c) => c.join('\n'));
}

export const sameCriteria = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
export const CRITERIA_HINT = 'One criterion per line. A line indented by two spaces belongs to the one above.';
