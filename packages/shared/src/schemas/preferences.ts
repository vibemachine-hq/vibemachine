/**
 * Owner preferences (SPEC §17.39, task 539): small UI settings stored on the master, so every device of the owner sees
 * the same. Today: the projects pinned to the top of the sidebar, in their order.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/** At most this many pinned projects. */
export const MAX_PINNED_PROJECTS = 50;

export const OwnerPreferences = named(
  'OwnerPreferences',
  z.object({
    /**
     * Ids of the pinned projects in sidebar order (first = top). Archived, trashed and unknown projects are left out
     * of the answer (and dropped from the stored list on the next write).
     */
    pinned_projects: z.array(Ulid),
    /** 0 before the first write. */
    version: z.int().min(0),
    updated_at: Timestamp.nullable(),
  }),
);
export type OwnerPreferences = z.infer<typeof OwnerPreferences>;

export const OwnerPreferencesPatch = named(
  'OwnerPreferencesPatch',
  z.object({
    /** The whole new list, ids or slugs, in order; duplicates are dropped. */
    pinned_projects: z.array(z.string().min(1).max(64)).max(MAX_PINNED_PROJECTS).optional(),
  }),
);
export type OwnerPreferencesPatch = z.infer<typeof OwnerPreferencesPatch>;
