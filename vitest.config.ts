import { defineConfig } from 'vitest/config';
import { testWorkers } from './scripts/test-workers.mjs';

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
    include: ['packages/*/src/**/*.test.{ts,tsx}', 'packages/*/test/**/*.test.{ts,tsx}', 'scripts/**/*.test.mjs'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    pool: 'forks',
    // VIBEM_TEST_WORKERS, default the run's CPUs (cgroup quota), at most 3 on a small host (task VM-530).
    maxWorkers: testWorkers().workers,
    // With every CPU busy (VIBEM_TEST_WORKERS) the default 5 s timeout failed tests that take < 1 s alone
    // (run-lifecycle.e2e, shared meta stale patterns): a hang still fails, after 15 s (task VM-530).
    testTimeout: 15_000,
    // Nodes started by tests never remove run containers of real VibeMachine instances on this host (task 269).
    env: { VIBEM_NODE_REAP_ORPHANS: '0' },
  },
});
