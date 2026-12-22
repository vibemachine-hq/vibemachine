/**
 * The model catalog with the provider's own list merged in (VM-2218): {@link MODEL_CATALOG} stays the source of hints,
 * aliases and order; models of Anthropic's Models API (`GET /v1/models`) that are newer than the maintained ones are
 * added, marked `from the provider`. Pure: the master fetches, the pickers merge.
 */
import { MODEL_CATALOG, retiredModel, type CatalogModel } from './controls.js';

/** A Claude model as the Models API lists it (the fields VibeMachine uses). */
export interface ProviderModel {
  id: string;
  display_name: string;
  created_at: string | null;
  max_input_tokens: number | null;
  max_tokens: number | null;
}

export const PROVIDER_MODEL_HINT = 'from the provider';

/** The models of a Models API page (`{data: […]}`); entries that are no Claude model are skipped, null: no list. */
export function parseProviderModels(body: unknown): ProviderModel[] | null {
  const data = (body as { data?: unknown } | null | undefined)?.data;
  if (!Array.isArray(data)) return null;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  return data.flatMap((raw: unknown) => {
    const m = (raw ?? {}) as Record<string, unknown>;
    const id = str(m.id);
    if (!id || !/^claude-[a-z0-9.-]{1,100}$/.test(id)) return [];
    return [
      {
        id,
        display_name: (str(m.display_name) ?? id).slice(0, 100),
        created_at: str(m.created_at),
        max_input_tokens: num(m.max_input_tokens),
        max_tokens: num(m.max_tokens),
      },
    ];
  });
}

const undated = (id: string) => id.replace(/-\d{8}$/, '');
/** `claude-opus-5-5` → `opus`. */
const family = (id: string) => id.split('-')[1] ?? '';
const time = (m: ProviderModel) => (m.created_at ? Date.parse(m.created_at) : NaN);

/**
 * `base` plus the provider's new models, after the maintained ones of Claude. The API also lists older models it still
 * serves, which the catalog leaves out on purpose: a model is new when it was released after the newest maintained
 * model of its family in the same answer (a family without one: after the oldest maintained model). Without a date to
 * compare it is offered. Retired models never come back.
 */
export function mergeModelCatalog(
  provider: readonly ProviderModel[],
  base: readonly CatalogModel[] = MODEL_CATALOG,
): readonly CatalogModel[] {
  const maintained = new Set(base.map((m) => m.id));
  const known = provider.filter((m) => maintained.has(undated(m.id)) && !Number.isNaN(time(m)));
  const isNew = (m: ProviderModel) => {
    const same = known.filter((k) => family(k.id) === family(m.id)).map(time);
    const since = same.length ? Math.max(...same) : Math.min(...known.map(time));
    return !(time(m) <= since);
  };
  const seen = new Set<string>();
  const added: CatalogModel[] = [];
  for (const m of provider) {
    if (maintained.has(m.id) || maintained.has(undated(m.id)) || seen.has(m.id)) continue;
    if (retiredModel(m.id) || !isNew(m)) continue;
    seen.add(m.id);
    added.push({ id: m.id, provider: 'claude', name: m.display_name, hint: PROVIDER_MODEL_HINT, aliases: [] });
  }
  if (!added.length) return base;
  const at = base.findLastIndex((m) => m.provider === 'claude') + 1;
  return [...base.slice(0, at), ...added, ...base.slice(at)];
}
