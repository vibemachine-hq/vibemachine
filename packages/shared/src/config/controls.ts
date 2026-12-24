/**
 * What the settings controls need besides the metadata (task 547): the zod schema of one config path (for inline
 * validation with the schema's message), the effort levels each provider accepts and model suggestions per provider.
 */
import { z } from 'zod';
import type { Provider } from '../schemas/common.js';
import { ConfigSchema, type Effort } from './schema.js';
import { MODE_DEFAULT_KEY, modeDefaultGroup } from './mode-defaults.js';
import type { ConfigShape } from './shape.js';

/** Effort levels each provider's CLI accepts (agent-adapters `CLAUDE_EFFORT_LEVELS` / `CODEX_EFFORT_LEVELS`). */
export const PROVIDER_EFFORTS: Readonly<Record<Provider, readonly Effort[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
};

/** A model of the catalog (task 560): exact id, provider, display name, a short hint and the CLI aliases. */
export interface CatalogModel {
  id: string;
  provider: Provider;
  name: string;
  /** Strength / cost in a few words. */
  hint: string;
  /** Short names the provider CLI also accepts (`opus` → the newest Opus). */
  aliases: readonly string[];
  /** The effort the provider uses when none is given (VM-2217), where its models page names one. */
  defaultEffort?: Effort;
}

/**
 * The maintained model catalog (task 560), the providers' current models (VM-1725: Claude from Anthropic's models
 * page, Codex the recommended models of OpenAI's Codex models page, 2026-12-14; Claude Opus/Sonnet 5.6 2026-12-22, VM-2217). Pickers and suggestions offer exactly
 * these. When a provider ships or retires a model, edit this list and {@link RETIRED_MODELS} below — nothing else.
 * A model id not listed here can still be typed in every picker (the run checks it).
 */
export const MODEL_CATALOG: readonly CatalogModel[] = [
  {
    id: 'claude-opus-5-6',
    provider: 'claude',
    name: 'Claude Opus 5.6',
    hint: 'strongest for hard work · highest cost',
    aliases: ['opus'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-fable-5-2',
    provider: 'claude',
    name: 'Claude Fable 5.2',
    hint: 'most capable family · use for the hardest tasks',
    aliases: ['fable'],
  },
  {
    id: 'claude-sonnet-5-6',
    provider: 'claude',
    name: 'Claude Sonnet 5.6',
    hint: 'balanced speed, quality and cost',
    aliases: ['sonnet'],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-opus-5-5',
    provider: 'claude',
    name: 'Claude Opus 5.5',
    hint: 'previous Opus · same price as 5.6',
    aliases: [],
    defaultEffort: 'medium',
  },
  {
    id: 'claude-sonnet-5-5',
    provider: 'claude',
    name: 'Claude Sonnet 5.5',
    hint: 'previous Sonnet · same price as 5.6',
    aliases: [],
    defaultEffort: 'high',
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'claude',
    name: 'Claude Haiku 5.5',
    hint: 'fast and cheapest · chores, small tasks',
    aliases: ['haiku'],
  },
  {
    id: 'gpt-6.3-astra',
    provider: 'codex',
    name: 'GPT-6.3 Astra',
    hint: 'strongest for demanding work · highest cost',
    aliases: [],
  },
  {
    id: 'gpt-6.2-sol',
    provider: 'codex',
    name: 'GPT-6.2 Sol',
    hint: 'everyday coding · balanced cost',
    aliases: [],
  },
  {
    id: 'gpt-6.1-terra',
    provider: 'codex',
    name: 'GPT-6.1 Terra',
    hint: 'fast · visual understanding (Codex CLI ≥ 0.159.0)',
    aliases: [],
  },
  {
    id: 'gpt-6-luna',
    provider: 'codex',
    name: 'GPT-6 Luna',
    hint: 'Codex default · most efficient, high-volume work',
    aliases: [],
  },
];

/** A model the provider retired (VM-1725): it left the pickers; a config that still names one shows a notice. */
export interface RetiredModel {
  id: string;
  provider: Provider;
  /** The catalog model to use instead. */
  use: string;
  /** When and where it was retired, in a few words. */
  note: string;
}

/**
 * Models the providers retired (VM-1725), kept beside the catalog so one edit moves a model from one list to the other.
 * Claude: Anthropic's model deprecations page (retired, plus Opus 4.5, retiring 2027-01-22); ids without a date are
 * the same models. Codex: the retired / removed models of OpenAI's Codex models page (ChatGPT sign-in).
 */
export const RETIRED_MODELS: readonly RetiredModel[] = [
  ...(
    [
      ['claude-opus-4-5-20251101', 'claude-opus-5-6', 'deprecated, retires 2027-01-22'],
      ['claude-opus-4-5', 'claude-opus-5-6', 'deprecated, retires 2027-01-22'],
      ['claude-sonnet-4-5-20250929', 'claude-sonnet-5-6', 'retired 2026-11-30'],
      ['claude-sonnet-4-5', 'claude-sonnet-5-6', 'retired 2026-11-30'],
      ['claude-opus-4-1-20250805', 'claude-opus-5-6', 'retired 2026-08-05'],
      ['claude-opus-4-1', 'claude-opus-5-6', 'retired 2026-08-05'],
      ['claude-opus-4-20250514', 'claude-opus-5-6', 'retired 2026-06-15'],
      ['claude-opus-4-0', 'claude-opus-5-6', 'retired 2026-06-15'],
      ['claude-sonnet-4-20250514', 'claude-sonnet-5-6', 'retired 2026-06-15'],
      ['claude-sonnet-4-0', 'claude-sonnet-5-6', 'retired 2026-06-15'],
      ['claude-3-haiku-20240307', 'claude-haiku-5-5', 'retired 2026-04-20'],
      ['claude-3-5-haiku-20241022', 'claude-haiku-5-5', 'retired 2026-02-19'],
      ['claude-3-5-haiku-latest', 'claude-haiku-5-5', 'retired 2026-02-19'],
      ['claude-3-7-sonnet-20250219', 'claude-sonnet-5-6', 'retired 2026-02-19'],
      ['claude-3-7-sonnet-latest', 'claude-sonnet-5-6', 'retired 2026-02-19'],
    ] as const
  ).map(([id, use, note]) => ({ id, provider: 'claude' as const, use, note })),
  ...(
    [
      ['gpt-5.6-sol', 'gpt-6.2-sol', 'removed from Codex 2026-12-02'],
      ['gpt-5.6-terra', 'gpt-6.1-terra', 'removed from Codex 2026-12-02'],
      ['gpt-5.5', 'gpt-6.2-sol', 'retired from Codex 2026-10-14'],
      ['gpt-5.3-codex-spark', 'gpt-6-luna', 'retired from Codex 2026-09-14'],
      ['gpt-5.4', 'gpt-6.2-sol', 'retired from Codex 2026-08-31'],
      ['gpt-5.4-mini', 'gpt-6-luna', 'retired from Codex 2026-08-31'],
      ['gpt-5.3-codex', 'gpt-6.2-sol', 'deprecated in Codex'],
      ['gpt-5.2', 'gpt-6.2-sol', 'deprecated in Codex'],
    ] as const
  ).map(([id, use, note]) => ({ id, provider: 'codex' as const, use, note })),
];

/** The retired model a value names (case-insensitive), or undefined (VM-1725). */
export function retiredModel(value: string): RetiredModel | undefined {
  const v = value.trim().toLowerCase();
  return v ? RETIRED_MODELS.find((m) => m.id === v) : undefined;
}

/** The notice for a retired model id: what it was, since when and what to use instead (VM-1725). */
export function retiredModelNotice(m: RetiredModel): string {
  return `${m.id} is retired (${m.note}) — use ${m.use}`;
}

/**
 * Every place a config document names a retired model (VM-1725): `<path>: <notice>` for each string value anywhere
 * in it (the model table, model rules, mode and lane overrides…), so a stored config that still names one shows it.
 */
export function retiredModelNotices(doc: unknown, path = ''): string[] {
  if (typeof doc === 'string') {
    const m = retiredModel(doc);
    return m ? [`${path || 'value'}: ${retiredModelNotice(m)}`] : [];
  }
  if (Array.isArray(doc)) return doc.flatMap((v, i) => retiredModelNotices(v, `${path}[${i}]`));
  if (doc && typeof doc === 'object') {
    return Object.entries(doc as Record<string, unknown>).flatMap(([k, v]) =>
      retiredModelNotices(v, path ? `${path}.${k}` : k),
    );
  }
  return [];
}

/** Models offered in a model picker; any other model id may still be typed. */
export const MODEL_SUGGESTIONS: Readonly<Record<Provider, readonly string[]>> = {
  claude: MODEL_CATALOG.filter((m) => m.provider === 'claude').map((m) => m.id),
  codex: MODEL_CATALOG.filter((m) => m.provider === 'codex').map((m) => m.id),
};

/** The catalog entry of a model id or alias (case-insensitive), optionally of one provider. */
export function findModel(
  value: string,
  provider?: Provider | null,
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): CatalogModel | undefined {
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  return catalog.find((m) => (!provider || m.provider === provider) && (m.id === v || m.aliases.includes(v)));
}

/**
 * Catalog models matching a search (task 560): every word of the query must occur in the id, name, alias, hint or
 * provider; an empty query lists all. Limited to one provider when given.
 */
export function searchModels(
  query: string,
  provider?: Provider | null,
  catalog: readonly CatalogModel[] = MODEL_CATALOG,
): CatalogModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.filter((m) => {
    if (provider && m.provider !== provider) return false;
    const hay = [m.id, m.name, m.hint, m.provider, ...m.aliases].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

type Def = { type?: string; innerType?: z.ZodType; valueType?: z.ZodType; in?: z.ZodType };
const defOf = (s: z.ZodType): Def => (s as unknown as { _zod: { def: Def } })._zod.def;

/** Strips optional/nullable/default/pipe wrappers to reach an object or record. */
function container(s: z.ZodType): z.ZodType {
  let cur = s;
  for (let i = 0; i < 10; i++) {
    const d = defOf(cur);
    if ((d.type === 'optional' || d.type === 'nullable' || d.type === 'default') && d.innerType) cur = d.innerType;
    else if (d.type === 'pipe' && d.in) cur = d.in;
    else break;
  }
  return cur;
}

/**
 * The zod schema of a concrete config path (objects by key, records by their value type), or undefined. A per-mode
 * group's `default` (VM-1664) has the schema of its modes, as in `configShapeAt` (VM-2520).
 */
export function settingSchema(path: string, root: z.ZodType = ConfigSchema): z.ZodType | undefined {
  let cur: z.ZodType = root;
  const segs = path.split('.');
  for (const [i, name] of segs.entries()) {
    const group = name === MODE_DEFAULT_KEY ? modeDefaultGroup(segs.slice(0, i).join('.')) : undefined;
    const seg = group ? group.modes[0]! : name;
    const c = container(cur);
    if (c instanceof z.ZodObject) {
      const next = (c.shape as Record<string, z.ZodType>)[seg];
      if (!next) return undefined;
      cur = next;
    } else if (defOf(c).type === 'record' && defOf(c).valueType) {
      cur = defOf(c).valueType!;
    } else {
      return undefined;
    }
  }
  return cur;
}

/**
 * The key tree of a config schema (VM-1464): objects by key, records as `*`, anything else a leaf (`true`) — exactly
 * the paths {@link settingSchema} resolves. Its value for {@link ConfigSchema} is kept zod-free in `shape.ts`
 * (`CONFIG_SHAPE`, checked by `shape.test.ts`) for the CLI, which must not load zod.
 */
export function configShape(root: z.ZodType = ConfigSchema): ConfigShape | true {
  const c = container(root);
  if (c instanceof z.ZodObject) {
    const out: ConfigShape = {};
    for (const [k, v] of Object.entries(c.shape as Record<string, z.ZodType>)) out[k] = configShape(v);
    return out;
  }
  if (defOf(c).type === 'record' && defOf(c).valueType) return { '*': configShape(defOf(c).valueType!) };
  return true;
}

/** The schema's message for an invalid value of `path` (first issue), or null when valid / unknown path. */
export function validateSetting(path: string, value: unknown): string | null {
  const schema = settingSchema(path);
  if (!schema) return null;
  const r = schema.safeParse(value);
  if (r.success) return null;
  const issue = r.error.issues[0];
  if (!issue) return 'invalid value';
  const where = issue.path.length ? `${issue.path.join('.')}: ` : '';
  return `${where}${issue.message}`;
}

/** `path` accepts `null` (unset / off). */
export function settingNullable(path: string): boolean {
  const schema = settingSchema(path);
  return !!schema && schema.safeParse(null).success;
}
