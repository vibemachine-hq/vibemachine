/** Config API documents (SPEC §5, API.md "Projects" / "Global"): one override layer plus the effective config. */
import { z } from 'zod';
import { CONFIG_LAYERS } from '../config/merge.js';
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
  }),
);
export type ConfigDocument = z.infer<typeof ConfigDocument>;

export const ConfigGetQuery = z.object({ effective: QueryFlag.optional(), explain: QueryFlag.optional() });

/**
 * `PATCH /config`, `PATCH /projects/:id/config`: a JSON Merge Patch (RFC 7396) of the layer's overrides — objects
 * merge, `null` removes a key (back to the lower layer), arrays and scalars replace.
 */
export const ConfigPatch = named('ConfigPatch', JsonObject.clone());
export type ConfigPatch = z.infer<typeof ConfigPatch>;
