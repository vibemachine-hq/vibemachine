/**
 * Moving a provider session to another account (task VM-1677, SPEC §17.30): a work run that hit its account's usage
 * limit resumes its session on the next usable account of the provider. Every account dir has one writer at a time,
 * so the session is never resumed in the old account's dir: its files are copied into the new account's provider dir
 * under the same relative paths, where the CLI's `--resume <id>` finds them.
 *
 * What a session leaves in the provider dir (`accounts/<id>/<provider>/`):
 *   - Claude: `projects/<cwd slug>/<session id>.jsonl` (the conversation) and `projects/<cwd slug>/<session id>/`
 *     (subagent transcripts, tool results), `todos/<session id>-*.json`, `file-history/<session id>/`;
 *   - Codex: `sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`;
 *   - the testkit's mock CLIs: `mock-sessions/<session id>.json`.
 * Only entries under those roots whose name contains the session id are copied; nothing else of the old account
 * (credentials, settings, other sessions) moves. Symlinks are never followed or copied.
 */
import { cp, lstat, mkdir, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** The roots of a provider dir that hold per-session state. */
export const SESSION_ROOTS = ['projects', 'sessions', 'todos', 'file-history', 'mock-sessions'] as const;

/** How deep below a root a session's entry may lie (Codex: `sessions/YYYY/MM/DD/<file>` = 4). */
const MAX_DEPTH = 4;

/** Session ids as the CLIs make them (UUIDs, the mock's ids): never a path, never short enough to match by chance. */
const SESSION_ID = /^[\w-]{8,200}$/;

/**
 * Copies session `sessionId`'s files from provider dir `fromDir` into `toDir` (same relative paths; dirs 0700, files
 * keep their mode). Returns the relative paths copied — empty when the old account has nothing of the session (the
 * resume then starts without it and the caller says so). Existing files of the target are overwritten: the old
 * account's copy is the newest (the target never ran this session, or ran an older segment of it).
 */
export async function copyProviderSession(fromDir: string, toDir: string, sessionId: string): Promise<string[]> {
  if (!SESSION_ID.test(sessionId)) throw new Error(`not a provider session id: ${sessionId.slice(0, 80)}`);
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.sort()) {
      const path = join(dir, name);
      const st = await lstat(path).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (name.includes(sessionId)) {
        if (st.isFile() || st.isDirectory()) found.push(path);
        continue;
      }
      if (st.isDirectory() && depth < MAX_DEPTH) await walk(path, depth + 1);
    }
  };
  for (const root of SESSION_ROOTS) await walk(join(fromDir, root), 1);
  const copied: string[] = [];
  for (const src of found) {
    const rel = relative(fromDir, src);
    const dest = join(toDir, rel);
    await mkdir(join(dest, '..'), { recursive: true, mode: 0o700 });
    await cp(src, dest, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: async (p) => !(await lstat(p)).isSymbolicLink(),
    });
    copied.push(rel);
  }
  return copied;
}
