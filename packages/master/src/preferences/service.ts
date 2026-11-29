/**
 * Owner preferences (SPEC §17.39, task 539): one small JSON document synced across the owner's devices. Today it holds
 * the projects pinned to the top of the sidebar, in order. Archived and trashed projects drop out by themselves: the
 * answer leaves them out, and the next write stores the list without them.
 */
import type { JsonObject, OwnerPreferences, OwnerPreferencesPatch, Project } from '@vibem/shared';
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

  private stored(): { pinned: string[]; version: number; updated_at: string | null; data: JsonObject } {
    const row = this.deps.repos.preferences.get();
    const raw = row?.data.pinned_projects;
    const pinned = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    return { pinned, version: row?.version ?? 0, updated_at: row?.updated_at ?? null, data: row?.data ?? {} };
  }

  get(): OwnerPreferences {
    const s = this.stored();
    return {
      pinned_projects: s.pinned.filter((id) => this.pinnable(id)),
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
      this.deps.repos.preferences.put(data);
      const out = this.get();
      this.deps.events?.publish({
        type: 'preferences.changed',
        actor,
        summary: `Pinned projects changed (${out.pinned_projects.length} pinned)`,
        data: { pinned_projects: out.pinned_projects },
      });
      return out;
    };
    return this.deps.events ? this.deps.events.atomic(run) : run();
  }
}
