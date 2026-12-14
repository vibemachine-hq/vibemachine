// Slowest test files first without a results cache (task VM-1490). vitest orders files by the durations of its last
// run (`node_modules/.vite/vitest/<hash>/results.json`); GitHub and fresh run workspaces have none, and vitest then
// falls back to file size — m3-acceptance (~2 min alone) started late and ended the step by itself. With a cached
// result for any file of the run vitest's order stays; else the checked-in KNOWN_SLOW files start first (in list
// order), then the other `*.e2e.test.*` files, then vitest's size order.
import { BaseSequencer } from 'vitest/node';

/**
 * Files measured slowest alone (VM-1490, re-measured after the VM-1932 splits; 8-CPU node), slowest first. Keep it
 * short; order matters, not precision.
 */
export const KNOWN_SLOW = [
  'packages/master/test/scenarios.e2e.test.ts',
  'packages/master/test/scenarios-lanes-conflict.e2e.test.ts',
  'packages/master/test/scenarios-batching.e2e.test.ts',
  'packages/master/test/scenarios-lanes.e2e.test.ts',
  'packages/master/test/run-lifecycle.e2e.test.ts',
  'packages/master/test/scenarios-limits.e2e.test.ts',
  'packages/master/test/scenarios-m5.e2e.test.ts',
  'packages/master/test/run-control.e2e.test.ts',
  'packages/master/test/scenarios-pipeline-agent.e2e.test.ts',
  'packages/master/test/pipeline-kubernetes-timeout.test.ts',
  'packages/master/test/integrations-migration.test.ts',
  'packages/master/test/provisions.test.ts',
];

const E2E = /\.e2e\.test\.[cm]?[jt]sx?$/;

/**
 * Rank of a file (lower starts earlier): its KNOWN_SLOW index, then every other e2e file, then the rest.
 * @param {string} file path relative to the repo root (forward slashes)
 */
export function slowRank(file) {
  const known = KNOWN_SLOW.indexOf(file);
  if (known >= 0) return known;
  return E2E.test(file) ? KNOWN_SLOW.length : KNOWN_SLOW.length + 1;
}

/**
 * Stable reorder of `files` (already in vitest's order) by slowRank within each run of the same project: vitest runs
 * projects in its sorted order, so files never move across a project boundary.
 * @template T
 * @param {T[]} files
 * @param {(f: T) => string} pathOf repo-relative path
 * @param {(f: T) => string} projectOf
 * @returns {T[]}
 */
export function slowFirst(files, pathOf, projectOf) {
  const out = [];
  let group = [];
  const flush = () => {
    const ranked = group.map((f, i) => ({ f, i, r: slowRank(pathOf(f)) }));
    ranked.sort((a, b) => a.r - b.r || a.i - b.i);
    out.push(...ranked.map((x) => x.f));
    group = [];
  };
  for (const f of files) {
    if (group.length > 0 && projectOf(group[0]) !== projectOf(f)) flush();
    group.push(f);
  }
  flush();
  return out;
}

/**
 * Splits the suite into vitest projects of at most `size` files each, slow-first (task VM-1490). vitest reuses a
 * worker (isolate: false) only while the next queued file belongs to the same project, so a worker lives for one
 * chunk: the import of the master's module graph is paid once per chunk and worker instead of once per file, and
 * whatever a test file leaks dies with its chunk (one worker grew past 2 GiB over packages/master/test alone).
 * @param {string[]} files repo-relative paths
 * @param {number} size
 * @param {number | undefined} seed VIBEM_TEST_SHUFFLE (shuffleSeed())
 * @returns {string[][]}
 */
export function testChunks(files, size, seed) {
  const byName = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const ordered = seed === undefined ? byName.sort((a, b) => slowRank(a) - slowRank(b)) : shuffled(byName, seed);
  const n = Math.max(1, Math.floor(size));
  const out = [];
  for (let i = 0; i < ordered.length; i += n) out.push(ordered.slice(i, i + n));
  return out;
}

/**
 * VIBEM_TEST_SHUFFLE=<integer seed>: files land in chunks and run within them in a seeded random order (finds tests
 * that depend on what ran before them in a reused worker). vitest's own --sequence.shuffle.files does not apply with a
 * custom sequencer, and it would mix the chunks (no reuse at all).
 */
export function shuffleSeed(env = process.env) {
  const raw = env.VIBEM_TEST_SHUFFLE?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`VIBEM_TEST_SHUFFLE must be an integer seed, got "${raw}"`);
  return n;
}

/** Seeded Fisher–Yates shuffle (mulberry32), a new array. */
export function shuffled(items, seed) {
  let a = seed >>> 0;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Files per chunk: VIBEM_TEST_CHUNK_FILES, default 40. */
export function chunkFiles(env = process.env) {
  const raw = env.VIBEM_TEST_CHUNK_FILES?.trim();
  if (!raw) return 40;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`VIBEM_TEST_CHUNK_FILES must be a positive integer, got "${raw}"`);
  return n;
}

export default class SlowFirstSequencer extends BaseSequencer {
  async sort(files) {
    const sorted = await super.sort(files);
    const seed = shuffleSeed();
    if (seed !== undefined) {
      const rank = new Map(shuffled(sorted, seed).map((spec, i) => [spec, i]));
      const project = (spec) => spec.project.name;
      return [...sorted].sort((a, b) =>
        project(a) === project(b) ? rank.get(a) - rank.get(b) : project(a) < project(b) ? -1 : 1,
      );
    }
    const cache = this.ctx.cache;
    if (files.some((spec) => cache.getTestSpecificationResult(spec))) return sorted;
    const root = this.ctx.config.root.replace(/\\/g, '/').replace(/\/?$/, '/');
    const rel = (spec) => spec.moduleId.replace(/\\/g, '/').replace(root, '');
    return slowFirst(sorted, rel, (spec) => spec.project.name);
  }
}
