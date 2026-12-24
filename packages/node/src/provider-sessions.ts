/**
 * `sessions.prune` (protocol 31, task VM-7): deletes the provider session files the platform created for runs whose
 * transcripts the master's retention removed. Only files of the named sessions inside the node's own account dirs
 * (`<data>/accounts/<account>/<provider>/`) are touched — never the host user's `~/.claude` / `~/.codex`.
 *
 * Every account dir is searched, not only the one of the run's present account (VM-2333): a run that moved to another
 * account on a usage limit left its conversation in the old one's dir too (VM-1677), a login made by hand has its dir
 * under the account's name (task 229), and the account may be gone from the run by now. Session ids are the CLIs'
 * random ones, so a name with the id is that session's:
 *
 * - Claude: `projects/<cwd>/<session>.jsonl` and `projects/<cwd>/<session>/` (subagent logs), `todos/<session>-*.json`,
 *   `file-history/<session>/`, `session-env/<session>/`.
 * - Codex: `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<session>.jsonl` (also under `archived_sessions/`).
 *
 * Runs with a vault credential kept their CLI state in the session dir, which is gone already: nothing is found, and
 * the run is reported as pruned.
 */
import { lstat, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodeSessionsPruneMessage, NodeSessionsPruneResult } from '@vibem/shared';
import type { SESSION_ROOTS } from './session-copy.js';

export type SessionsPruneInput = NodeSessionsPruneMessage['sessions'];

const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const ACCOUNT = /^[0-9A-Za-z]{26}$/;

/**
 * The roots of a provider dir with per-session entries and how deep these lie (1 = directly below). A root that moves
 * with a session ({@link SESSION_ROOTS}) must be here too: the type asks for it.
 */
const ROOTS: Readonly<Record<(typeof SESSION_ROOTS)[number] | 'archived_sessions' | 'session-env', number>> = {
  projects: 2,
  sessions: 4,
  archived_sessions: 4,
  todos: 1,
  'file-history': 1,
  'session-env': 1,
  'mock-sessions': 1,
};

/** Answers `none` when the path is not there (any more); any other error says that something may be left. */
const absent =
  <T>(none: T) =>
  (err: NodeJS.ErrnoException): T => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return none;
    throw err;
  };

const list = (dir: string): Promise<string[]> => readdir(dir).catch(absent<string[]>([]));

/** Whether a file called `name` belongs to session `id`: `<id>.json[l]`, `<id>-….json[l]` or `….-<id>.json[l]`. */
function isSessionFile(name: string, id: string): boolean {
  const base = /^(.+)\.jsonl?$/.exec(name)?.[1];
  return base !== undefined && (base === id || base.startsWith(`${id}-`) || base.endsWith(`-${id}`));
}

/** The entries of the sessions `ids` under a provider dir, by session id. One walk serves all of them. */
async function sessionEntries(providerDir: string, ids: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const name of await list(dir)) {
      const path = join(dir, name);
      // Symlinks are neither followed nor deleted.
      const st = await lstat(path).catch(absent(null));
      const id = st?.isFile()
        ? ids.find((i) => isSessionFile(name, i))
        : st?.isDirectory()
          ? ids.find((i) => i === name)
          : undefined;
      if (id !== undefined) found.set(id, [...(found.get(id) ?? []), path]);
      else if (st?.isDirectory() && depth > 1) await walk(path, depth - 1);
    }
  };
  for (const [root, depth] of Object.entries(ROOTS)) await walk(join(providerDir, root), depth);
  return found;
}

/** The provider dirs of every account dir, whatever its name; `assertOwn` throws for one that is a host login. */
async function providerDirs(
  accountsDir: string,
  provider: string,
  assertOwn: ((dir: string) => void) | undefined,
): Promise<string[]> {
  const out: string[] = [];
  for (const account of await list(accountsDir)) {
    const dir = join(accountsDir, account, provider);
    if (!(await stat(dir).catch(absent(null)))?.isDirectory()) continue;
    try {
      assertOwn?.(join(accountsDir, account));
      assertOwn?.(dir);
    } catch {
      continue; // no run was given it either
    }
    out.push(dir);
  }
  return out;
}

/**
 * Deletes the named sessions' files in every account dir of `accountsDir`. A run is `pruned` only when nothing of its
 * session is left: a dir that cannot be read or a file that cannot be deleted is an error, and the master asks again.
 */
export async function pruneProviderSessions(
  accountsDir: string,
  sessions: SessionsPruneInput,
  assertOwn?: (dir: string) => void,
): Promise<NodeSessionsPruneResult> {
  const result: NodeSessionsPruneResult = { pruned: [], files: 0, errors: [] };
  const valid = sessions.filter((s) => {
    const ok = SESSION.test(s.session_id) && (s.account_id === null || ACCOUNT.test(s.account_id));
    if (!ok) result.errors.push(`run ${s.run_id}: invalid session or account id`);
    return ok;
  });
  for (const provider of new Set(valid.map((s) => s.provider))) {
    const mine = valid.filter((s) => s.provider === provider);
    const ids = [...new Set(mine.map((s) => s.session_id))];
    const failed = new Map<string, string>();
    let unread: string | undefined;
    const dirs = await providerDirs(accountsDir, provider, assertOwn).catch((err: Error) => {
      unread = err.message;
      return [];
    });
    for (const dir of dirs) {
      const entries = await sessionEntries(dir, ids).catch((err: Error) => {
        unread = err.message;
        return new Map<string, string[]>();
      });
      for (const [id, paths] of entries) {
        for (const path of paths) {
          try {
            await rm(path, { recursive: true, force: true });
            result.files++;
          } catch (err) {
            failed.set(id, (err as Error).message);
          }
        }
      }
    }
    for (const s of mine) {
      const why = failed.get(s.session_id) ?? unread;
      if (why === undefined) result.pruned.push(s.run_id);
      else result.errors.push(`run ${s.run_id}: ${why}`.slice(0, 500));
    }
  }
  return result;
}
