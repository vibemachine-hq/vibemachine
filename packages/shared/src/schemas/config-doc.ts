/** Config API documents (SPEC §5, API.md "Projects" / "Global"): one override layer plus the effective config. */
import { z } from 'zod';
import { CONFIG_LAYERS } from '../config/merge.js';
import { DANGER_SWITCHES } from '../config/danger.js';
import { JsonObject, QueryFlag, Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

export const ConfigLayerName = named('ConfigLayer', z.enum(CONFIG_LAYERS));

export const ConfigExplainItem = named(
  'ConfigExplainEntry',
  z.object({
    path: z.string(),
    value: z.unknown(),
    source: ConfigLayerName,
    overridden: z.array(z.object({ source: ConfigLayerName, value: z.unknown() })),
    /** The environment variable that overrides this value at runtime (task 530); the stored value has no effect. */
    env_override: z.object({ name: z.string(), value: z.unknown() }).optional(),
  }),
);

export const ConfigDocument = named(
  'ConfigDocument',
  z.object({
    layer: z.enum(['global', 'project']),
    project_id: Ulid.nullable(),
    /** The overrides stored in this layer (a partial config). */
    data: JsonObject,
    /** Version for `If-Match`: the global config row, or the project. */
    version: z.int().min(0),
    updated_at: Timestamp.nullable(),
    /** With `?effective=1`: defaults → global (→ project) merged. */
    effective: JsonObject.optional(),
    /** With `?explain=1`: provenance of every leaf of the effective config. */
    explain: z.array(ConfigExplainItem).optional(),
    /** Only in a patch answer saved with `?force=1` (task VM-117): e.g. run limits no online node fits. */
    warnings: z.array(z.string()).optional(),
    /**
     * Only in a patch answer that named retired keys (VM-1601): each was applied as its mapping (renamed, or dropped
     * when the setting is gone); `use` = the key that holds it now, null when nothing replaces it. One release only;
     * later such keys are refused.
     */
    deprecated: z.array(z.object({ key: z.string(), use: z.string().nullable(), note: z.string() })).optional(),
  }),
);
export type ConfigDocument = z.infer<typeof ConfigDocument>;

export const ConfigGetQuery = z.object({
  effective: QueryFlag.optional(),
  explain: QueryFlag.optional(),
  /**
   * `flat` (VM-1683, for one release after Settings v2): the stored layer (`data`) with every per-mode group's
   * `default` expanded into its modes, for clients that read stored layers per mode. Default: as stored.
   */
  form: z.enum(['stored', 'flat']).optional(),
});

/** `PATCH …/config?force=1` (task VM-117): save run limits no online node fits (the answer carries a warning). */
export const ConfigPatchQuery = z.object({
  force: QueryFlag.optional(),
  /**
   * The owner confirms that the patch grants dangerous permissions (task VM-900): without it such a patch answers 409
   * `dangerous_grant` with the warning and the capabilities.
   */
  confirm_danger: QueryFlag.optional(),
});

/**
 * `PATCH /config`, `PATCH /projects/:id/config`: a JSON Merge Patch (RFC 7396) of the layer's overrides — objects
 * merge, `null` removes a key (back to the lower layer), `{"$null": true}` stores an explicit null (task 463), arrays and
 * scalars replace.
 */
export const ConfigPatch = named('ConfigPatch', JsonObject.clone());
export type ConfigPatch = z.infer<typeof ConfigPatch>;

/**
 * `POST /config/danger` (decision 51, task 319): turns a danger switch on (owner password required) or off, in the
 * global layer or a project's. `revert_after_minutes` (default 60) sets the auto-revert; null = until turned off.
 */
export const DangerSwitchRequest = named(
  'DangerSwitchRequest',
  z.object({
    switch: z.enum(DANGER_SWITCHES),
    on: z.boolean(),
    /** Project id or slug; absent = the global layer. */
    project: z.string().min(1).max(200).optional(),
    /** Required to turn a switch on (re-entered owner password). */
    password: z.string().min(1).max(1024).optional(),
    revert_after_minutes: z
      .int()
      .min(1)
      .max(7 * 24 * 60)
      .nullable()
      .optional(),
    /** `danger_mode` only (task VM-471): the node (id or name) whose host the session runs on; absent = the master's. */
    node: z.string().min(1).max(200).optional(),
  }),
);
export type DangerSwitchRequest = z.infer<typeof DangerSwitchRequest>;

/** Every danger switch that is on right now (UI banner; `GET /config/danger`). */
export const DangerState = named(
  'DangerState',
  z.object({
    active: z.array(
      z.object({
        switch: z.enum(DANGER_SWITCHES),
        layer: z.enum(['global', 'project']),
        project_id: Ulid.nullable(),
        project_name: z.string().nullable(),
        /** Auto-revert time; null = until the owner turns it off. */
        until: z.string().nullable(),
        banner: z.string(),
        /** `danger_mode` (task VM-471): the host node, null = the master's host. */
        node: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
      }),
    ),
    warning: z.string(),
  }),
);
export type DangerState = z.infer<typeof DangerState>;

/** `GET /config/check` (task VM-124): names in config layers that no entity answers to. */
export const ConfigCheck = named(
  'ConfigCheck',
  z.object({
    dangling: z.array(
      z.object({
        /** `global` or the project's slug. */
        layer: z.string(),
        project_id: Ulid.nullable(),
        /** The concrete config path (`mcp.dev`). */
        path: z.string(),
        /** account | secret | mcp | skill */
        kind: z.string(),
        names: z.array(z.string()),
      }),
    ),
  }),
);
export type ConfigCheck = z.infer<typeof ConfigCheck>;
