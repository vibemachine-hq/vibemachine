/**
 * A task's extra verification checks (task VM-1746): the field holds one check per line (bullets and numbering are
 * dropped). A check counts as reported when the handoff (or the verify note) repeats it — whitespace, case and
 * backticks aside — or names every anchor of it: its backticked parts and its words that look like a path, file,
 * command or measure (`scripts/cluster-it.sh`, `390`, `screens-settings.spec.ts`).
 */

/** The checks of a verification field, one per non-empty line. */
export function verificationChecks(text: string | null | undefined): string[] {
  return (text ?? '')
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean);
}

const norm = (s: string) => s.replace(/`/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Backticked parts and words with a slash, a dot inside, a digit or `--` (paths, files, commands, sizes). */
function anchors(check: string): string[] {
  const ticked = [...check.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
  const words = check
    .replace(/`[^`]*`/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[("'[]+|[)"',.:;!?\]]+$/g, ''))
    .filter((w) => /[/\\]|\w\.\w|\d|^--?\w/.test(w));
  return [...new Set([...ticked, ...words].map(norm).filter(Boolean))];
}

/** The checks of `verification` that `report` (handoff plus verify note) does not report. */
export function unreportedChecks(verification: string | null | undefined, report: string): string[] {
  const text = norm(report);
  return verificationChecks(verification).filter((check) => {
    if (text.includes(norm(check))) return false;
    const a = anchors(check);
    return !(a.length > 0 && a.every((x) => text.includes(x)));
  });
}
