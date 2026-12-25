// The branch name pattern of runs (`agent_branch_pattern`, SPEC §4.2; VM-2831): zod-free, checked by the master's
// schema and at the field of the Repos page.

const RUN = '{run}';
/** A run id (ULID), what `{run}` becomes. */
const RUN_ID = '[0-9A-HJKMNP-TV-Z]{26}';
/** The run id examples are shown with. */
export const EXAMPLE_RUN_ID = '01JB2Q8Z6R4T0V5W7X9Y3A1C2D';

/** The branch a run gets from the pattern. */
export function runBranchName(pattern: string, runId: string): string {
  return pattern.replace(RUN, () => runId);
}

/**
 * Why a branch pattern is refused, or undefined when it is fine: `{run}` exactly once (every run needs its own branch)
 * and a branch name git and the push grant of a run accept (letters, digits, `.`, `_`, `/`, `-`; at most 200 long).
 */
export function agentBranchPatternProblem(pattern: string): string | undefined {
  const parts = pattern.split(RUN).length - 1;
  if (parts === 0) return 'must contain {run}';
  if (parts > 1) return 'must contain {run} only once';
  const branch = runBranchName(pattern, EXAMPLE_RUN_ID);
  if (branch.length > 200) return 'is too long: a branch name has at most 200 characters';
  if (!/^[A-Za-z0-9._/-]+$/.test(branch)) return 'may only have letters, digits, ".", "_", "/" and "-" beside {run}';
  if (!/^[A-Za-z0-9]/.test(branch)) return 'must start with a letter, a digit or {run}';
  if (/\.\.|\/\/|\/\.|\.lock(\/|$)|\.\/|[/.]$/.test(branch)) return 'is not a valid git branch name';
  return undefined;
}

/** Whether `branch` is one a run gets from the pattern. */
export function isRunBranch(pattern: string, branch: string): boolean {
  const [before = '', after] = pattern.split(RUN);
  if (after === undefined || !branch.startsWith(before) || !branch.endsWith(after)) return false;
  return new RegExp(`^${RUN_ID}$`).test(branch.slice(before.length, branch.length - after.length));
}
