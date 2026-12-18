// The unit test files known to be slow (VM-1490): the sequencer starts them first, the slow-file report of
// `pnpm test` (scripts/test-rerun.mjs, VM-2154) holds them to a wider budget. No imports: plain node reads it.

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
