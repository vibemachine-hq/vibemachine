/**
 * Owner preferences (SPEC §17.39, task 539): small UI settings stored on the master, so every device of the owner sees
 * the same: the projects pinned to the top of the sidebar, in their order, and the interface mode (VM-1779).
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import { named } from './registry.js';

/** At most this many pinned projects. */
export const MAX_PINNED_PROJECTS = 50;

/**
 * Interface mode (VM-1779): `simple` hides the expert concepts (lanes, pipelines, guards, placement, run modes, history,
 * advanced settings) from the navigation and the pages; `expert` shows everything. Hidden pages still open by link.
 */
export const UI_MODES = ['simple', 'expert'] as const;
export const UiMode = named('UiMode', z.enum(UI_MODES));
export type UiMode = z.infer<typeof UiMode>;

/** The mode of a master that never stored one: a new install starts simple (existing ones were migrated to expert). */
export const DEFAULT_UI_MODE: UiMode = 'simple';

export const OwnerPreferences = named(
  'OwnerPreferences',
  z.object({
    /**
     * Ids of the pinned projects in sidebar order (first = top). Archived, trashed and unknown projects are left out
     * of the answer (and dropped from the stored list on the next write).
     */
    pinned_projects: z.array(Ulid),
    /** The interface mode (VM-1779); `simple` until the owner switches (installs from before it were set to `expert`). */
    ui_mode: UiMode,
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
    /** The interface mode (VM-1779). */
    ui_mode: UiMode.optional(),
  }),
);
export type OwnerPreferencesPatch = z.infer<typeof OwnerPreferencesPatch>;
