/**
 * Owner preferences (SPEC §17.39, task 539): one small JSON document synced across the owner's devices. Today it holds
 * the projects pinned to the top of the sidebar, in order, and the interface mode (VM-1779: `simple` until the owner
 * switches; installs from before it were set to `expert` by a data migration). Archived and trashed projects drop out by themselves: the
 * answer leaves them out, and the next write stores the list without them.
 */
import {
  DEFAULT_UI_MODE,
  UI_MODES,
  type JsonObject,
  type OwnerPreferences,
  type OwnerPreferencesPatch,
  type Project,
  type UiMode,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/bus.js';

/** Project statuses that can stay pinned (archived and trashed ones drop out). */
const PINNABLE: ReadonlySet<Project['status']> = new Set(['active', 'paused', 'done']);

export interface PreferencesDeps {
  repos: Pick<Repositories, 'preferences' | 'projects'>;
  events?: EventBus;
}

export class PreferencesService {
  constructor(private readonly deps: PreferencesDeps) {}

  private pinnable(id: string): boolean {
    const p = this.deps.repos.projects.get(id);
    return !!p && !p.internal && PINNABLE.has(p.status);
  }

  private stored(): { pinned: string[]; mode: UiMode; version: number; updated_at: string | null; data: JsonObject } {
    const row = this.deps.repos.preferences.get();
    const raw = row?.data.pinned_projects;
    const pinned = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    return {
      pinned,
      mode: uiModeOf(row?.data),
      version: row?.version ?? 0,
      updated_at: row?.updated_at ?? null,
      data: row?.data ?? {},
    };
  }

  get(): OwnerPreferences {
    const s = this.stored();
    return {
      pinned_projects: s.pinned.filter((id) => this.pinnable(id)),
      ui_mode: s.mode,
      version: s.version,
      updated_at: s.updated_at,
    };
  }

  patch(body: OwnerPreferencesPatch, actor: string, ifMatch?: number[]): OwnerPreferences {
    const run = () => {
      const s = this.stored();
      checkVersion({ version: s.version }, ifMatch);
      const data: JsonObject = { ...s.data };
      if (body.pinned_projects) {
        const ids: string[] = [];
        for (const ref of body.pinned_projects) {
          const p = this.deps.repos.projects.resolve(ref);
          if (!p || p.internal) throw HttpError.badRequest(`project not found: ${ref}`);
          if (!PINNABLE.has(p.status)) {
            throw HttpError.badRequest(`project ${p.slug} is ${p.status} and cannot be pinned`);
          }
          if (!ids.includes(p.id)) ids.push(p.id);
        }
        data.pinned_projects = ids;
      } else {
        data.pinned_projects = s.pinned.filter((id) => this.pinnable(id));
      }
      if (body.ui_mode) data.ui_mode = body.ui_mode;
      this.deps.repos.preferences.put(data);
      const out = this.get();
      const modeChanged = out.ui_mode !== s.mode;
      this.deps.events?.publish({
        type: 'preferences.changed',
        actor,
        summary:
          modeChanged && !body.pinned_projects
            ? `Interface mode set to ${out.ui_mode}`
            : `Pinned projects changed (${out.pinned_projects.length} pinned)`,
        data: { pinned_projects: out.pinned_projects, ui_mode: out.ui_mode },
      });
      return out;
    };
    return this.deps.events ? this.deps.events.atomic(run) : run();
  }
}

/** The stored interface mode (VM-1779), else the default of a new install. */
export function uiModeOf(data: JsonObject | undefined): UiMode {
  const raw = data?.ui_mode;
  return typeof raw === 'string' && (UI_MODES as readonly string[]).includes(raw) ? (raw as UiMode) : DEFAULT_UI_MODE;
}

/** Id of the data migration that keeps installs from before simple mode in expert mode (VM-1779). */
export const UI_MODE_MIGRATION_ID = 'VM-1779-ui-mode';

/**
 * Whether this is an install from before simple mode (VM-1779) whose owner never chose a mode: it has a project of its
 * own (a fresh install has none when the master first starts). Those keep the interface they know: `expert`.
 */
export function uiModeMigrationNeeded(repos: Pick<Repositories, 'preferences' | 'projects'>): boolean {
  if (repos.preferences.get()?.data.ui_mode !== undefined) return false;
  return repos.projects.list().some((p) => !p.internal);
}

/** Stores `expert` for an existing install (see {@link uiModeMigrationNeeded}); a no-op otherwise. */
export function migrateUiMode(repos: Pick<Repositories, 'preferences' | 'projects'>): boolean {
  if (!uiModeMigrationNeeded(repos)) return false;
  repos.preferences.put({ ...(repos.preferences.get()?.data ?? {}), ui_mode: 'expert' });
  return true;
}
