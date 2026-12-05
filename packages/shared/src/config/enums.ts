/**
 * Config enums the run and registry schemas share with the config schema. A module of its own (task VM-762) so
 * those schemas, and through them the node agent, use them without loading the whole config schema;
 * `config/schema.ts` re-exports them.
 */

/**
 * Reasoning effort levels accepted by any provider CLI (each adapter validates its own subset and maps aliases:
 * Claude low…max; Codex none…ultra with `minimal` = `none`).
 */
export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Effort = (typeof EFFORTS)[number];

/** Where built images live (task VM-206; `builtin` = the master's own registry, the default since VM-292). */
export const REGISTRY_KINDS = ['builtin', 'none', 'gitea', 'external'] as const;
export type RegistryKind = (typeof REGISTRY_KINDS)[number];
