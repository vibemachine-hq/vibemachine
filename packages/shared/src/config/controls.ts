/**
 * What the settings controls need besides the metadata (task 547): the zod schema of one config path (for inline
 * validation with the schema's message), the effort levels each provider accepts and model suggestions per provider.
 */
import { z } from 'zod';
import type { Provider } from '../schemas/common.js';
import { ConfigSchema, type Effort } from './schema.js';

/** Effort levels each provider's CLI accepts (agent-adapters `CLAUDE_EFFORT_LEVELS` / `CODEX_EFFORT_LEVELS`). */
export const PROVIDER_EFFORTS: Readonly<Record<Provider, readonly Effort[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
};

/** Models offered in a model picker; any other model id may still be typed. */
export const MODEL_SUGGESTIONS: Readonly<Record<Provider, readonly string[]>> = {
  claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  codex: ['gpt-6-luna', 'gpt-5.5'],
};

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
