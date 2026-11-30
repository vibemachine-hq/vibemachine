import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * PATH for git as a host sees it (task VM-129): inside the `vibemachine-run` image the run's remote helper
 * `git-remote-vibem-push-denied` is on PATH (/usr/local/bin) and turns git's raw "vibem-push-denied" error into a
 * readable message; tests that assert the raw behaviour drop that directory (unless git itself lives there). Tests of
 * the readable message put the helper on PATH explicitly.
 */
export function hostGitPath(path = process.env.PATH ?? ''): string {
  return path
    .split(delimiter)
    .filter((d) => !(existsSync(join(d, 'git-remote-vibem-push-denied')) && !existsSync(join(d, 'git'))))
    .join(delimiter);
}
