import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { defineConfig } from 'vitest/config';
import { testWorkers } from './scripts/test-workers.mjs';
import SlowFirstSequencer, { chunkFiles, shuffleSeed, testChunks } from './scripts/vitest-sequencer.mjs';

const root = import.meta.dirname;
const TEST_FILE = /\.test\.(ts|tsx|mjs)$/;

/**
 * Files that need a fresh process (isolate: true); everything else reuses its worker across the files of its chunk
 * (task VM-1490: re-importing the master's module graph per file was a third of the test step). Add a file here only
 * for state a test cannot reset, and say why.
 * - server.test.ts: process.emit('SIGTERM') reaches the shutdown handlers of every master the worker started before
 *   (exit 1 instead of the graceful 0).
 * - attachment-large.test.ts: forces full GCs to measure live memory; each one also walks the heap that earlier files
 *   of a reused worker left behind, which took the test from 2 s to over 120 s (VM-3116).
 */
export const ISOLATED = ['packages/master/src/server.test.ts', 'packages/master/test/attachment-large.test.ts'];

/** The suite's files, as `include` below would find them: packages/*\/src|test/**, scripts/**\/*.test.mjs. */
function testFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string, match: RegExp) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path, match);
      else if (match.test(e.name)) out.push(relative(root, path).split('\\').join('/'));
    }
  };
  for (const pkg of readdirSync(join(root, 'packages'))) {
    for (const sub of ['src', 'test']) walk(join(root, 'packages', pkg, sub), /\.test\.tsx?$/);
  }
  walk(join(root, 'scripts'), /\.test\.mjs$/);
  return out.filter((f) => TEST_FILE.test(f) && !ISOLATED.includes(f));
}

const exclude = ['**/node_modules/**', '**/dist/**'];

export default defineConfig({
  // Run tests on workspace sources, not stale `dist/`: tests run in Vite's SSR environment, which ignores
  // `resolve.conditions`, so the condition is set for both environments.
  resolve: { conditions: ['@vibem/source'] },
  ssr: {
    resolve: {
      conditions: ['@vibem/source', 'module', 'node', 'development|production'],
      externalConditions: ['@vibem/source', 'node'],
    },
  },
  test: {
    pool: 'forks',
    // Workers are reused across the files of a chunk (isolate: false; VIBEM_TEST_CHUNK_FILES, default 40, task
    // VM-1490); a new chunk starts fresh workers. Chunks are named so vitest runs them in order, slow files first.
    projects: [
      ...testChunks(testFiles(), chunkFiles(), shuffleSeed()).map((files, i) => ({
        extends: true,
        test: { name: `chunk-${String(i + 1).padStart(2, '0')}`, include: files, exclude, isolate: false },
      })),
      { extends: true, test: { name: 'isolated', include: ISOLATED, exclude, isolate: true } },
    ],
    // Known-slow and e2e files first within a chunk when there is no results cache (fresh workspaces, GitHub).
    sequence: { sequencer: SlowFirstSequencer },
    // VIBEM_TEST_WORKERS, default the run's CPUs (cgroup quota), at most 3 on a small host (task VM-530), at most one
    // per 1.25 GiB of memory above 1 GiB (VM-1490).
    maxWorkers: testWorkers().workers,
    // With every CPU busy (VIBEM_TEST_WORKERS) the default 5 s timeout failed tests that take < 1 s alone
    // (run-lifecycle.e2e, shared meta stale patterns): a hang still fails, after 15 s (task VM-530).
    testTimeout: 15_000,
    // Hooks build whole masters (about 2 s alone, over vitest's default 10 s with the suite and other runs on the node,
    // VM-3038); a failed hook fails every test of its file.
    hookTimeout: 30_000,
    // Nodes started by tests never remove run containers of real VibeMachine instances on this host (task 269).
    env: { VIBEM_NODE_REAP_ORPHANS: '0', VIBEM_NODE_MDNS: '0' },
  },
});
