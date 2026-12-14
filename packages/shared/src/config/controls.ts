/**
 * What the settings controls need besides the metadata (task 547): the zod schema of one config path (for inline
 * validation with the schema's message), the effort levels each provider accepts and model suggestions per provider.
 */
import { z } from 'zod';
import type { Provider } from '../schemas/common.js';
import { ConfigSchema, type Effort } from './schema.js';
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
}

/**
 * The maintained model catalog (task 560), newest first per provider. Update it when a provider ships a model; a
 * model id not listed here can still be typed in every picker (the run checks it).
 */
export const MODEL_CATALOG: readonly CatalogModel[] = [
  {
    id: 'claude-opus-5-5',
    provider: 'claude',
    name: 'Claude Opus 5.5',
    hint: 'strongest for hard work · highest cost',
    aliases: ['opus'],
  },
  {
    id: 'claude-fable-5-2',
    provider: 'claude',
    name: 'Claude Fable 5.2',
    hint: 'most capable family · use for the hardest tasks',
    aliases: ['fable'],
  },
  {
    id: 'claude-sonnet-5-5',
    provider: 'claude',
    name: 'Claude Sonnet 5.5',
    hint: 'balanced speed, quality and cost',
    aliases: ['sonnet'],
  },
  {
    id: 'claude-haiku-5-5',
    provider: 'claude',
    name: 'Claude Haiku 5.5',
    hint: 'fast and cheapest · chores, small tasks',
    aliases: ['haiku'],
  },
  { id: 'gpt-6-luna', provider: 'codex', name: 'GPT-6 Luna', hint: 'Codex default · strong coding', aliases: [] },
  { id: 'gpt-5.5', provider: 'codex', name: 'GPT-5.5', hint: 'previous generation · cheaper', aliases: [] },
];

/** Models offered in a model picker; any other model id may still be typed. */
export const MODEL_SUGGESTIONS: Readonly<Record<Provider, readonly string[]>> = {
  claude: MODEL_CATALOG.filter((m) => m.provider === 'claude').map((m) => m.id),
  codex: MODEL_CATALOG.filter((m) => m.provider === 'codex').map((m) => m.id),
};

/** The catalog entry of a model id or alias (case-insensitive), optionally of one provider. */
export function findModel(value: string, provider?: Provider | null): CatalogModel | undefined {
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  return MODEL_CATALOG.find((m) => (!provider || m.provider === provider) && (m.id === v || m.aliases.includes(v)));
}

/**
 * Catalog models matching a search (task 560): every word of the query must occur in the id, name, alias, hint or
 * provider; an empty query lists all. Limited to one provider when given.
 */
export function searchModels(query: string, provider?: Provider | null): CatalogModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return MODEL_CATALOG.filter((m) => {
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

/** The zod schema of a concrete config path (objects by key, records by their value type), or undefined. */
export function settingSchema(path: string, root: z.ZodType = ConfigSchema): z.ZodType | undefined {
  let cur: z.ZodType = root;
  for (const seg of path.split('.')) {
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
