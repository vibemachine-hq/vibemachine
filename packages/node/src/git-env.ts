/**
 * The environment of the node's own git calls (task VM-1103): the node's env without the variables that tell git
 * which repository to use. A node started from a git hook or a shell inside a worktree inherits `GIT_DIR`,
 * `GIT_WORK_TREE`, `GIT_INDEX_FILE`, …: every git call would then read or write that repository instead of the browse
 * copy or session worktree in its `cwd`. The list is git's own (`git rev-parse --local-env-vars`, what git clears for
 * a nested repository).
 */
export const GIT_REPO_ENV = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
] as const;

/** `base` (default the node's env) without {@link GIT_REPO_ENV} and the `GIT_CONFIG_KEY_n`/`_VALUE_n` pairs, then `extra`. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of GIT_REPO_ENV) delete env[name];
  for (const name of Object.keys(env)) if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete env[name];
  return { ...env, ...extra };
}
