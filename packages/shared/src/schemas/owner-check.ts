// Owner check evidence (task VM-1662): zod-free, so the CLI's light entry can use it.

/**
 * Where a run verified the work before handing a check to the owner (task VM-1662): `docker` (containers in the run,
 * incl. foreign architectures under QEMU), `test_machine` (a throwaway test machine, VM-534), `fixtures` (recorded
 * fixtures or fakes) or `none` (nothing the run has could check it; `reason` says why).
 */
export const OWNER_CHECK_VERIFIED_IN = ['docker', 'test_machine', 'fixtures', 'none'] as const;
export type OwnerCheckVerifiedIn = (typeof OWNER_CHECK_VERIFIED_IN)[number];

/** How the owner check card names each place (task VM-1662): "verified in a test machine". */
export const OWNER_CHECK_VERIFIED_IN_LABELS: Record<OwnerCheckVerifiedIn, string> = {
  docker: 'Docker',
  test_machine: 'a test machine',
  fixtures: 'fixtures',
  none: 'nothing',
};
