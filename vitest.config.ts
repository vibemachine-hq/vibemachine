import { defineConfig } from 'vitest/config';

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
    maxWorkers: 3,
    // Nodes started by tests never remove run containers of real VibeMachine instances on this host (task 269).
    env: { VIBEM_NODE_REAP_ORPHANS: '0' },
  },
});
