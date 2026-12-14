/**
 * Checks by touched path at review (task VM-1745): the commands and e2e specs `verification.paths` requires for the
 * paths a task's merges recorded, and which commands the dev run's log does not show. The review answer carries them
 * (`required_checks`) and `vibem task review` prints the missing ones as a warning; nothing is refused. The log can lag
 * the run by a few seconds (the node spools it), so a command run just before the review may still count as missing.
 */
import {
  missingCommands,
  parseTranscript,
  requiredChecks,
  resolveConfig,
  type ConfigOverrides,
  type JsonObject,
  type Task,
} from '@vibem/shared';

/** What a review answer says about the checks by touched path; null when the map names nothing for the task. */
export interface ReviewChecks {
  commands: string[];
  e2e: string[];
  missing: string[];
}

/** Raw transcript lines of a run, page by page (`TranscriptService.read`). */
export type TranscriptReader = (
  runId: string,
  opts: { format: 'raw'; afterSeq?: number; limit: number },
) => { items: readonly object[]; next_after_seq: number | null };

/** Most transcript lines read for one review (a long run has tens of thousands). */
const MAX_LINES = 100_000;

/** The shell commands of a run's transcript (Claude `Bash` calls, Codex command executions), in order. */
export function shellCommands(read: TranscriptReader, runId: string): string[] {
  const lines: string[] = [];
  let after: number | undefined;
  while (lines.length < MAX_LINES) {
    const page = read(runId, { format: 'raw', limit: 5000, ...(after !== undefined ? { afterSeq: after } : {}) });
    for (const i of page.items) {
      const line = (i as { line?: unknown }).line;
      if (typeof line === 'string') lines.push(line);
    }
    if (page.next_after_seq === null || page.items.length === 0) break;
    after = page.next_after_seq;
  }
  return parseTranscript(lines)
    .calls.filter((c) => c.name === 'Bash')
    .map((c) => c.input.command)
    .filter((c): c is string => typeof c === 'string');
}

/** The task's checks by touched path and the commands `ran` does not show; null when none applies. */
export function reviewChecks(
  layers: { global: JsonObject | undefined; project: JsonObject | undefined },
  task: Pick<Task, 'merged'>,
  ran: () => readonly string[],
): ReviewChecks | null {
  const rules = resolveConfig({
    global: layers.global as ConfigOverrides | undefined,
    project: layers.project as ConfigOverrides | undefined,
  }).config.verification.paths;
  if (rules.length === 0) return null;
  const paths = Object.values(task.merged ?? {}).flatMap((m) => m.paths);
  const req = requiredChecks(rules, paths);
  if (req.commands.length === 0 && req.e2e.length === 0) return null;
  return { commands: req.commands, e2e: req.e2e, missing: missingCommands(req.commands, ran()) };
}
