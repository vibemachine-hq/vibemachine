/**
 * Zod schemas of the permissions (task VM-897): the `permissions.<role>` config document and the `GET /permissions`
 * view. The catalog, defaults, presets and resolver are zod-free in `permissions-catalog.ts`.
 */
import { z } from 'zod';
import {
  PERMISSION_PRESETS,
  PERMISSION_ROLES,
  PERMISSION_VALUES,
  permissionDocIssues,
  type PermissionPreset as PresetName,
  type PermissionRole as RoleName,
  type PermissionRoleDoc as RoleDocName,
  type PermissionValue as ValueName,
} from './permissions-catalog.js';

import { DANGER_SWITCHES } from './config/danger.js';

export * from './permissions-catalog.js';

export const PermissionRole = z.enum(PERMISSION_ROLES);
export type PermissionRole = RoleName;
export const PermissionValue = z.enum(PERMISSION_VALUES);
export type PermissionValue = ValueName;
export const PermissionPreset = z.enum(PERMISSION_PRESETS);
export type PermissionPreset = PresetName;

/**
 * A role's override document: `{"*": v}` for everything, `{"<group>": {"*": v, "<action>": v}}`. JSON so a config
 * patch merges it key by key (`vibem config set permissions.dev.tasks.note allow`).
 */
export const PermissionRoleDoc = z
  .record(z.string(), z.union([PermissionValue, z.record(z.string(), PermissionValue)]))
  .superRefine((doc, ctx) => {
    for (const issue of permissionDocIssues(doc)) ctx.addIssue({ code: 'custom', ...issue });
  });
// The local const hides the catalog's type of the same name from `export *`; re-export it explicitly.
export type PermissionRoleDoc = RoleDocName;

export const PermissionEntryView = z.object({
  capability: z.string(),
  group: z.string(),
  label: z.string(),
  danger: z.boolean(),
  /** Owner-only (VM-1928): no layer or preset changes it. */
  owner_only: z.literal(true).optional(),
  value: PermissionValue,
  source: z.enum(['default', 'global', 'project']),
  key: z.string().nullable(),
  default: PermissionValue,
  /** When the deciding key expires (`permissions_until`, VM-900). */
  until: z.string().optional(),
  /**
   * The danger preset whose key decides this controller value (VM-1928: an `allow` until the preset's expiry), or
   * danger mode opening a shipped default that is not `allow` (VM-1927): which switch, the config layer that turned it
   * on and when it reverts (null = no expiry). View only.
   */
  widened_by: z
    .object({
      switch: z.enum(DANGER_SWITCHES),
      layer: z.enum(['global', 'project']),
      until: z.string().nullable(),
    })
    .optional(),
});

/**
 * `permissions_until.<role>` (task VM-900): when keys of the same layer's `permissions.<role>` expire, by key (`*`,
 * `group.*`, `group.action`) → ISO time.
 */
export const PermissionUntilDoc = z.record(z.string(), z.iso.datetime({ offset: true })).superRefine((doc, ctx) => {
  for (const key of Object.keys(doc)) {
    const [group, action] = key.split('.', 2);
    if (key === '*') continue;
    const issues = action ? permissionDocIssues({ [group!]: { [action]: 'allow' } }) : [{ path: [key], message: '' }];
    if (issues.length) {
      ctx.addIssue({ code: 'custom', path: [key], message: `expected *, <group>.* or <group>.<action>: ${key}` });
    }
  }
});

/** A run's permissions as fixed at its start (`Run.stamps.permissions`, task VM-900). */
export const RunPermissionsStamp = z.object({
  /** A stamp of a run recorded as research/design (before VM-1839) reads as dev: the roles went (VM-1890). */
  role: z.preprocess((v) => (v === 'research' || v === 'design' ? 'dev' : v), PermissionRole),
  /** When they were fixed (dispatch). */
  at: z.string(),
  /** The role's documents of the global and project layers then (null = none). */
  global: PermissionRoleDoc.nullable(),
  project: PermissionRoleDoc.nullable(),
  /** Their expiries then. */
  until: z.object({
    global: z.record(z.string(), z.string()).nullable(),
    project: z.record(z.string(), z.string()).nullable(),
  }),
});
export type RunPermissionsStamp = z.infer<typeof RunPermissionsStamp>;

/** `GET /permissions`: effective permissions per role, with the layer that decided each value. */
export const PermissionsView = z.object({
  project_id: z.string().nullable(),
  /** `?run=`: the run whose permissions these are (fixed at its start, VM-900). */
  run_id: z.string().optional(),
  /** When the run's permissions were fixed; absent = live (a run from before VM-900 or not started yet). */
  fixed_at: z.string().optional(),
  roles: z.array(
    z.object({
      role: PermissionRole,
      label: z.string(),
      /** Capabilities whose value differs from the shipped default. */
      changed: z.int().min(0),
      entries: z.array(PermissionEntryView),
    }),
  ),
});
export type PermissionsView = z.infer<typeof PermissionsView>;

export const PermissionsQuery = z.object({
  role: PermissionRole.optional(),
  /** Project ULID or slug: its layer on top of the global one. */
  project: z.string().min(1).optional(),
  /** Only capabilities whose value differs from the shipped default. */
  changed: z.enum(['1', 'true', '0', 'false']).optional(),
  /** A run's permissions as fixed at its start (VM-900); its role and project. */
  run: z.string().min(1).optional(),
});
