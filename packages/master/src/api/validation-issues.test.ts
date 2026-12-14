// Validation issues name the exact path and what is expected there (VM-1770).
import { TaskBulkRequest, TaskCreate } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { validationIssues } from './validation-issues.js';

const issuesOf = (schema: z.ZodType, value: unknown, where = 'body') => {
  const res = schema.safeParse(value);
  if (res.success) throw new Error('expected a failure');
  return validationIssues(res.error.issues, where, schema, value);
};

describe('validation issues (VM-1770)', () => {
  it('a missing field is required with its type; a wrong type says what it got', () => {
    expect(issuesOf(TaskCreate, { description: 'x' })).toContainEqual({
      path: 'body.title',
      message: 'required (expected string)',
    });
    expect(issuesOf(TaskCreate, { title: 7 })).toContainEqual({
      path: 'body.title',
      message: 'expected string, received number',
    });
  });

  it('an unknown key lists the keys allowed at that path', () => {
    // A body schema that drops unknown keys: named once the call fails anyway (a guessed `name` for `title`).
    const issues = issuesOf(TaskCreate, { name: 'y' });
    expect(issues[0]).toEqual({ path: 'body.title', message: 'required (expected string)' });
    expect(issues.at(-1)!.path).toBe('body');
    expect(issues.at(-1)!.message).toMatch(/^unknown key "name"; allowed: title, description, acceptance, type,/);
    const nested = z.object({ a: z.object({ x: z.number(), y: z.number() }).strict().optional() }).strict();
    expect(issuesOf(nested, { a: { x: 1, y: 2, z: 3, w: 4 } })).toEqual([
      { path: 'body.a', message: 'unknown keys "z", "w"; allowed: x, y' },
    ]);
  });

  it('a union names the types it takes; a bulk op names the ops', () => {
    const union = z.object({ labels: z.union([z.string(), z.array(z.string())]) });
    expect(issuesOf(union, { labels: 3 })).toEqual([{ path: 'body.labels', message: 'expected string or array' }]);
    const [op] = issuesOf(TaskBulkRequest, { ops: [{ op: 'add', task: { title: 'x' } }] });
    expect(op!.path).toBe('body.ops.0.op');
    expect(op!.message).toContain("'create' | 'update' | 'delete' | 'action'");
  });

  it('enum values are listed; the where prefix leads every path', () => {
    expect(issuesOf(TaskCreate, { title: 'x', type: 'story' }, 'query')).toEqual([
      expect.objectContaining({ path: 'query.type', message: expect.stringContaining('"feature"|"bug"') }),
    ]);
  });
});
