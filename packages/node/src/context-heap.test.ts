// The repo map's outline cache must not pin the text of the files it outlined (VM-1917: a cached symbol was a view
// into its file's whole text, so every cached commit held the repo's source — the steamdeck node's steady heap climb).
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ownString, REPO_MAP_CACHE, RepoMapProvider } from './context.js';
import type { GitRunner } from './workspace.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const MB = 1024 * 1024;

function liveHeap(): number {
  for (let i = 0; i < 3; i++) gc();
  return process.memoryUsage().heapUsed;
}

describe('repo map outline cache (VM-1917)', () => {
  it('keeps the symbols, not the files they came from, for the last few commits only', async () => {
    let commit = 0;
    const files = Array.from({ length: 20 }, (_, i) => `packages/core/src/module-number-${i}.ts`);
    const git: GitRunner = {
      run: async (args) =>
        args.includes('rev-parse') ? `${String(commit).padStart(40, '0')}\n` : `${files.join('\0')}\0`,
    };
    // Every file: one exported function and ~200 KB of body, a fresh string per read (as from disk). The name is long:
    // V8 copies substrings under 13 characters, longer ones are views into the file.
    const readFile = async () =>
      `export function handleIncomingRequestForCommit${commit}(input: string) {\n${`  const filler = '${'x'.repeat(100)}';\n`.repeat(1800)}}\n`;
    const p = new RepoMapProvider({ git, readFile });
    const gather = () => p.gather({ projectId: 'p', taskIds: [], terms: [], budgetTokens: 4000, worktree: '/repo' });
    await gather();
    const before = liveHeap();
    // A branch that moves: one new commit per run, more than the cache keeps (each outline read ≈ 4 MB of files).
    for (commit = 1; commit <= REPO_MAP_CACHE + 4; commit++) {
      const [snippet] = await gather();
      expect(snippet!.text).toContain(`handleIncomingRequestForCommit${commit}()`);
    }
    const grown = (liveHeap() - before) / MB;
    // Pinned bodies: ≈ 4 MB per cached commit (> 30 MB); symbols alone: well under 1 MB.
    expect(grown).toBeLessThan(5);
  });

  it('ownString copies the characters, not the parent', () => {
    const parent = `head ${'y'.repeat(10_000)} tail`;
    const copy = ownString(parent.slice(5, 40));
    expect(copy).toBe('y'.repeat(35));
  });
});
