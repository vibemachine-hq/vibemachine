/**
 * Zod-free usage breakdown groups (SPEC §17.8.1, task VM-1007), shared by the usage schemas and the light CLI entry
 * (`vibem usage --group-by`): in `schemas/run.ts` they pulled zod into the CLI bundle (task VM-1068).
 */
export const USAGE_GROUPS = ['project', 'mode', 'lane', 'milestone', 'task', 'account', 'model', 'run'] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];
