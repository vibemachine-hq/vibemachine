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
  value: PermissionValue,
  source: z.enum(['default', 'global', 'project']),
  key: z.string().nullable(),
  default: PermissionValue,
});

/** `GET /permissions`: effective permissions per role, with the layer that decided each value. */
export const PermissionsView = z.object({
  project_id: z.string().nullable(),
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
});
