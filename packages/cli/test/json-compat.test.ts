// The backward-compatibility check of `--json` contracts (task VM-862).
import { Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { breakingChanges } from './json-compat.js';

const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'output', unrepresentable: 'any' }) as Record<string, unknown>;

const base = z.object({
  id: z.string(),
  status: z.enum(['ready', 'done']),
  count: z.number().int(),
  note: z.string().optional(),
  tags: z.array(z.string()),
  owner: z.object({ name: z.string(), at: z.string().nullable() }),
});

describe('breakingChanges (task VM-862)', () => {
  it('accepts additive changes: new fields, new enum values, narrower types', () => {
    const after = base.extend({
      extra: z.string(),
      status: z.enum(['ready', 'done', 'waiting']),
      owner: z.object({ name: z.string(), at: z.string(), since: z.number() }),
      note: z.string(),
    });
    expect(breakingChanges(schema(base), schema(after))).toEqual([]);
  });

  it('reports removed fields, optional or nullable now, type changes and lost arrays (nested too)', () => {
    const after = z.object({
      status: z.enum(['ready', 'done']),
      count: z.string(),
      note: z.string().nullable().optional(),
      tags: z.string(),
      owner: z.object({ name: z.string().optional(), at: z.string().nullable() }),
      id: z.string().nullable(),
    });
    expect(breakingChanges(schema(base), schema(after)).sort()).toEqual(
      [
        'count: may now be string (was number)',
        'id: may now be null (was string)',
        'note: may now be null (was string)',
        'owner.name: no longer always present',
        'tags: may now be string (was array)',
      ].sort(),
    );
    expect(breakingChanges(schema(base), schema(base.omit({ owner: true })))).toEqual(['owner: removed']);
  });

  it('catches a field dropped from the real Task schema inside a list page', () => {
    const page = (t: z.ZodType) => z.object({ items: z.array(t), next_cursor: z.string().nullable() });
    expect(breakingChanges(schema(page(Task)), schema(page(Task)))).toEqual([]);
    expect(breakingChanges(schema(page(Task)), schema(page(Task.omit({ title: true }))))).toEqual([
      'items[].title: removed',
    ]);
  });
});
