/**
 * Checks by touched path (task VM-1745): the project's `verification.paths` map says which commands a change touching
 * some paths needs before review (dev runs) and which e2e specs its test run runs. Pure; used by the prompt builder,
 * the review answer and the test run's context.
 */
import { sharedPathMatch } from './merge-gate.js';
import type { PathCheckRule } from './schema.js';

/** One rule a change matched: its index in the map, its patterns and the changed files that matched. */
export interface MatchedPathRule {
  rule: number;
  paths: readonly string[];
  files: string[];
}

/** The checks a set of changed paths needs, each command and spec once, in map order. */
export interface RequiredChecks {
  commands: string[];
  e2e: string[];
  matched: MatchedPathRule[];
}

/** The rules of `rules` that `changed` touches and what they require. */
export function requiredChecks(rules: readonly PathCheckRule[], changed: readonly string[]): RequiredChecks {
  const out: RequiredChecks = { commands: [], e2e: [], matched: [] };
  rules.forEach((r, i) => {
    const files = changed.filter((f) => r.paths.some((p) => sharedPathMatch(p, f)));
    if (files.length === 0) return;
    out.matched.push({ rule: i, paths: r.paths, files });
    for (const c of r.commands) if (!out.commands.includes(c)) out.commands.push(c);
    for (const e of r.e2e ?? []) if (!out.e2e.includes(e)) out.e2e.push(e);
  });
  return out;
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Whether a required command ran: one of the run's shell commands contains it (whitespace folded), e.g. `pnpm vitest
 * run packages/shared/src/config` in `cd /ws && timeout 600 pnpm vitest run packages/shared/src/config 2>&1 | tail`.
 */
export function commandRan(required: string, ran: readonly string[]): boolean {
  const want = squash(required);
  return want.length > 0 && ran.some((c) => squash(c).includes(want));
}

/** The required commands no shell command of the run shows. */
export function missingCommands(required: readonly string[], ran: readonly string[]): string[] {
  return required.filter((c) => !commandRan(c, ran));
}

/** The map as prompt lines: `- <patterns> → run: <commands>; e2e: <specs>`. Empty for an empty map. */
export function pathChecksLines(rules: readonly PathCheckRule[]): string[] {
  return rules.map((r) => {
    const parts = [
      r.commands.length ? `run: ${r.commands.map((c) => `\`${c}\``).join(', ')}` : '',
      r.e2e?.length ? `e2e (test runs): ${r.e2e.map((e) => `\`${e}\``).join(', ')}` : '',
    ].filter(Boolean);
    return `- ${r.paths.map((p) => `\`${p}\``).join(', ')} → ${parts.join('; ') || 'nothing'}`;
  });
}
