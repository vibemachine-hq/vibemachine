/**
 * Validation issues a caller can act on (VM-1770): every `validation_failed` names the exact path and what was expected
 * there, so a model that guessed a tool's body fixes it in one more call. On top of zod's own message: a missing field
 * says `required (expected string)`, an unknown key lists the keys allowed at that path, a union names the types it
 * takes.
 */
import type { z } from 'zod';

export interface ValidationIssue {
  path: string;
  message: string;
}

type ZodIssue = z.core.$ZodIssue;

/** The object schema at `path` below `schema` (optional, nullable, default and pipe wrappers unwrapped), if any. */
function objectAt(schema: z.ZodType, path: readonly PropertyKey[]): Record<string, unknown> | undefined {
  let cur: unknown = schema;
  const unwrap = () => {
    for (let i = 0; i < 10; i++) {
      const def = (cur as { def?: { type?: string; innerType?: unknown; in?: unknown } } | undefined)?.def;
      if (!def) return;
      if (
        def.innerType &&
        ['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch'].includes(def.type ?? '')
      )
        cur = def.innerType;
      else if (def.type === 'pipe' && def.in) cur = def.in;
      else return;
    }
  };
  unwrap();
  for (const seg of path) {
    const shape = (cur as { shape?: Record<string, unknown> } | undefined)?.shape;
    if (!shape || typeof seg !== 'string' || !(seg in shape)) return undefined;
    cur = shape[seg];
    unwrap();
  }
  return (cur as { shape?: Record<string, unknown> } | undefined)?.shape;
}

const MAX_KEYS_LISTED = 30;

/** One issue as a line: what is wrong and what is expected, without zod's `Invalid input: ` prefix. */
export function issueMessage(issue: ZodIssue, schema?: z.ZodType): string {
  const base = issue.message.replace(/^Invalid input: /, '');
  switch (issue.code) {
    case 'invalid_type':
      return / received undefined$/.test(issue.message) ? `required (expected ${issue.expected})` : base;
    case 'unrecognized_keys': {
      const unknown = issue.keys.map((k) => `"${k}"`).join(', ');
      const shape = schema ? objectAt(schema, issue.path) : undefined;
      const allowed = shape ? Object.keys(shape) : [];
      const list =
        allowed.length > MAX_KEYS_LISTED ? `${allowed.slice(0, MAX_KEYS_LISTED).join(', ')}, …` : allowed.join(', ');
      return `unknown key${issue.keys.length === 1 ? '' : 's'} ${unknown}${allowed.length ? `; allowed: ${list}` : ''}`;
    }
    case 'invalid_union': {
      const expected = [
        ...new Set(
          issue.errors.flatMap((branch) =>
            branch.flatMap((b) => (b.path.length === 0 && b.code === 'invalid_type' ? [String(b.expected)] : [])),
          ),
        ),
      ];
      return expected.length ? `expected ${expected.join(' or ')}` : base;
    }
    default:
      return base;
  }
}

/**
 * zod issues → `[{path, message}]` with `where` (`body`, `query`, `params`) leading each path. With the value sent:
 * keys an object schema that is not strict would drop silently are named too (a guessed `name` for `title`), since
 * the call failed anyway.
 */
export function validationIssues(
  issues: readonly ZodIssue[],
  where: string,
  schema?: z.ZodType,
  value?: unknown,
): ValidationIssue[] {
  const out = issues.map((i) => ({
    path: [where, ...i.path.map(String)].join('.'),
    message: issueMessage(i, schema),
  }));
  const shape = schema ? objectAt(schema, []) : undefined;
  const reported = issues.some((i) => i.code === 'unrecognized_keys' && i.path.length === 0);
  if (shape && !reported && value && typeof value === 'object' && !Array.isArray(value)) {
    const extra = Object.keys(value).filter((k) => !(k in shape));
    if (extra.length > 0) {
      out.push({
        path: where,
        message: issueMessage(
          { code: 'unrecognized_keys', keys: extra, path: [], message: '', input: value } as ZodIssue,
          schema,
        ),
      });
    }
  }
  return out;
}
