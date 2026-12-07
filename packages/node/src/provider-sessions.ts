/**
 * `sessions.prune` (protocol 31, task VM-7): deletes the provider session files the platform created for runs whose
 * transcripts the master's retention removed. Only files of the named sessions inside the node's own account dirs
 * (`<data>/accounts/<id>/<provider>/`) are touched — never the host user's `~/.claude` / `~/.codex`:
 *
 * - Claude: `projects/<cwd>/<session>.jsonl` and `projects/<cwd>/<session>/` (subagent logs), `todos/<session>-*.json`.
 * - Codex: `sessions/<yyyy>/<mm>/<dd>/rollout-<time>-<session>.jsonl` (also under `archived_sessions/`).
 *
 * Runs without an account kept their CLI state in the container or the session dir, which are gone already: nothing
 * to delete, reported as pruned. A missing account dir is the same.
 */
import { lstat, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { NodeSessionsPruneMessage, NodeSessionsPruneResult } from '@vibem/shared';

export type SessionsPruneInput = NodeSessionsPruneMessage['sessions'];

const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const ACCOUNT = /^[0-9A-Za-z]{26}$/;

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  });
}

async function isDir(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() ?? false;
}

/** Paths of one session's files under a provider dir. */
async function sessionFiles(providerDir: string, provider: 'claude' | 'codex', id: string): Promise<string[]> {
  const out: string[] = [];
  if (provider === 'claude') {
    const projects = join(providerDir, 'projects');
    for (const cwd of await list(projects)) {
      const dir = join(projects, cwd);
      if (!(await isDir(dir))) continue;
      for (const name of await list(dir)) if (name === `${id}.jsonl` || name === id) out.push(join(dir, name));
    }
    const todos = join(providerDir, 'todos');
    for (const name of await list(todos)) {
      if (name === `${id}.json` || (name.startsWith(`${id}-`) && name.endsWith('.json'))) out.push(join(todos, name));
    }
  } else {
    for (const top of ['sessions', 'archived_sessions']) {
      const root = join(providerDir, top);
      const walk = async (dir: string, depth: number): Promise<void> => {
        for (const name of await list(dir)) {
          const path = join(dir, name);
          if (name.startsWith('rollout-') && name.endsWith(`-${id}.jsonl`)) out.push(path);
          else if (depth < 3 && (await isDir(path))) await walk(path, depth + 1);
        }
      };
      await walk(root, 0);
    }
  }
  return out;
}

/** Deletes the named sessions' files under `<accountsDir>/<account id>/<provider>/`. */
export async function pruneProviderSessions(
  accountsDir: string,
  sessions: SessionsPruneInput,
): Promise<NodeSessionsPruneResult> {
  const result: NodeSessionsPruneResult = { pruned: [], files: 0, errors: [] };
  for (const s of sessions) {
    if (!SESSION.test(s.session_id) || (s.account_id !== null && !ACCOUNT.test(s.account_id))) {
      result.errors.push(`run ${s.run_id}: invalid session or account id`);
      continue;
    }
    // No account dir: a vault credential, or a provider without node logins (gemini's sessions live in the session
    // dir, removed with it; VM-1155).
    if (s.account_id === null || (s.provider !== 'claude' && s.provider !== 'codex')) {
      result.pruned.push(s.run_id);
      continue;
    }
    try {
      const files = await sessionFiles(join(accountsDir, s.account_id, s.provider), s.provider, s.session_id);
      for (const f of files) await rm(f, { recursive: true, force: true });
      result.files += files.length;
      result.pruned.push(s.run_id);
    } catch (err) {
      result.errors.push(`run ${s.run_id}: ${(err as Error).message}`.slice(0, 500));
    }
  }
  return result;
}
