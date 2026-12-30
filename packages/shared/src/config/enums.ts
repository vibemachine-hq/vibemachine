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

/**
 * Parts a backup may hold (VM-1530): the database (with the doctor's state), the vault key (`master.key`, only when it
 * lives in the data dir), the internal TLS CA, built-in git repos, artifacts, run transcripts, the built-in container
 * registry's images, the in-process node's identity and settings, and the projects' files (VM-3075).
 */
export const BACKUP_PARTS = [
  'database',
  'vault_key',
  'tls',
  'git',
  'artifacts',
  'transcripts',
  'registry',
  'node',
  /** Large files of projects (SPEC §17.46). */
  'project_files',
] as const;
