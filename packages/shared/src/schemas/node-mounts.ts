/**
 * Node mounts and env (task VM-135, SPEC §4.7.2): the schemas; the path, env-name and scope rules live in
 * `node-mounts-rules.ts` (no zod, shared with light clients).
 */
import { z } from 'zod';
import { parseExternalSecretRef } from './secret-ref.js';
import { named } from './registry.js';
import { NODE_RUN_MODES } from './node-settings-meta.js';
import { NODE_ENV_VALUE_MAX, NODE_MOUNT_MODES } from './node-mounts-rules.js';

export * from './node-mounts-rules.js';

/** Which runs a mount or env var reaches: every list given must match (absent/empty = any). */
export const NodeMountScope = named(
  'NodeMountScope',
  z.object({
    /** Project ids or slugs; absent/empty = every project. */
    projects: z.array(z.string().min(1).max(100)).max(50).optional(),
    /** Modes (`dev`, `test`, `merge`, `controller`, `chat`, `terminal`); absent/empty = every mode. */
    modes: z.array(z.enum(NODE_RUN_MODES)).max(NODE_RUN_MODES.length).optional(),
  }),
  'Scope of a node mount or env var (task VM-135): projects and/or modes; absent = all',
);
export type NodeMountScope = z.infer<typeof NodeMountScope>;

export const NodeMount = named(
  'NodeMount',
  z.object({
    /** Short id (`m1`, `m2`, …) used to remove it. */
    id: z.string().min(1).max(32),
    /** Host path on the node (a containerised node must see it at the same path). */
    source: z.string().min(1).max(1000),
    /** Path inside the run. */
    target: z.string().min(1).max(1000),
    mode: z.enum(NODE_MOUNT_MODES),
    scope: NodeMountScope,
    /** true = a run of the scope fails before its container starts when the source is missing; false = skipped. */
    required: z.boolean(),
    description: z.string().max(300).optional(),
  }),
  'A host path a node mounts into runs automatically (task VM-135)',
);
export type NodeMount = z.infer<typeof NodeMount>;

export const NodeMountInput = named(
  'NodeMountInput',
  z.object({
    source: z.string().min(1).max(1000),
    /** Path inside the run; absent = the source path. */
    target: z.string().min(1).max(1000).optional(),
    /** Default `ro`; `rw` needs the owner's confirmation when a controller asks. */
    mode: z.enum(NODE_MOUNT_MODES).default('ro'),
    scope: NodeMountScope.optional(),
    required: z.boolean().default(false),
    description: z.string().max(300).optional(),
  }),
  'A new node mount (task VM-135; path checks: nodeMountSourceProblem, nodeMountTargetProblem)',
);
export type NodeMountInput = z.input<typeof NodeMountInput>;

export const NodeEnvVar = named(
  'NodeEnvVar',
  z.object({
    name: z.string().min(1).max(128),
    /** Plain value (shown to owners and controllers); exclusive with `secret`. */
    value: z.string().max(NODE_ENV_VALUE_MAX).optional(),
    /**
     * Vault secret name (resolved for a run only when the secret is scoped to the run's project) or an external ref
     * `<integration>:<mount>/<path>#<key>` (VM-1221; the secrets integration must allow the run's project).
     */
    secret: z.string().min(1).max(600).optional(),
    scope: NodeMountScope,
  }),
  'An env var a node passes into runs automatically (task VM-135)',
);
export type NodeEnvVar = z.infer<typeof NodeEnvVar>;

export const NodeEnvInput = named(
  'NodeEnvInput',
  z
    .object({
      value: z.string().max(NODE_ENV_VALUE_MAX).optional(),
      /** A vault secret name or an external ref into a `secrets` integration (VM-1221). */
      secret: z
        .string()
        .refine((s) => /^[A-Z][A-Z0-9_]{0,127}$/.test(s) || parseExternalSecretRef(s) !== null, {
          message: 'expected a vault secret name or <integration>:<mount>/<path>#<key>',
        })
        .optional(),
      scope: NodeMountScope.optional(),
    })
    .refine((v) => (v.value === undefined) !== (v.secret === undefined), {
      message: 'give exactly one of value or secret',
    }),
  'Value (or vault secret reference) and scope of a node env var (task VM-135)',
);
export type NodeEnvInput = z.input<typeof NodeEnvInput>;
