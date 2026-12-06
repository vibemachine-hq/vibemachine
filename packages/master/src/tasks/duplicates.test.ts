import type { Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { draftOf, findDuplicates, normalizeTitle, repeatedCreate, similarity } from './duplicates.js';

let n = 0;
const task = (title: string, extra: Partial<Task> = {}): Task =>
  ({
    id: `id${++n}`,
    key: `VM-${n}`,
    title,
    description: '',
    status: 'ready',
    version: 1,
    created_by: 'owner',
    created_at: new Date(0).toISOString(),
    ...extra,
  }) as Task;

describe('normalizeTitle', () => {
  it('drops case, accents, punctuation and extra whitespace', () => {
    expect(normalizeTitle('  Fix:  Login-bug!! ')).toBe('fix login bug');
    expect(normalizeTitle('Café Ünïcode')).toBe('cafe unicode');
    expect(normalizeTitle('Задача: тест')).toBe('задача тест');
  });
});

describe('similarity', () => {
  it('is 1 for the same normalised title and high for a small edit', () => {
    expect(similarity(draftOf('Fix login bug'), draftOf('fix: login bug'))).toBe(1);
    expect(similarity(draftOf('Fix login bug'), draftOf('Fix login bugs'))).toBeGreaterThan(0.85);
  });
  it('is low for different tasks that share a word', () => {
    expect(similarity(draftOf('Task 1'), draftOf('Task 2'))).toBeLessThan(0.85);
    expect(similarity(draftOf('Fix login bug'), draftOf('Add dark mode to settings'))).toBeLessThan(0.3);
  });
  it('a matching description can raise a similar title over the threshold, never lower it', () => {
    const desc = 'The login form rejects valid passwords when the email contains a plus sign character';
    const a = draftOf('Login rejects valid passwords', desc);
    const b = draftOf('Login refuses valid password', desc);
    const titleOnly = similarity(draftOf('Login rejects valid passwords'), draftOf('Login refuses valid password'));
    expect(similarity(a, b)).toBeGreaterThan(titleOnly);
    const other = draftOf('Login rejects valid passwords', 'completely different words about kubernetes clusters here');
    expect(similarity(draftOf('Login rejects valid passwords', desc), other)).toBe(1);
  });
});

describe('findDuplicates', () => {
  it('finds exact titles always and similar ones from the threshold, open tasks only, best first', () => {
    const tasks = [
      task('Fix login bugs'),
      task('Fix login bug', { status: 'done' }),
      task('fix login bug', { status: 'in_progress' }),
      task('Something else'),
    ];
    const found = findDuplicates(tasks, 'Fix login bug', undefined, 0.85);
    expect(found.map((c) => [c.title, c.exact])).toEqual([
      ['fix login bug', true],
      ['Fix login bugs', false],
    ]);
    expect(found[0]?.score).toBe(1);
    // null = exact titles only.
    expect(findDuplicates(tasks, 'Fix login bug', undefined, null).map((c) => c.title)).toEqual(['fix login bug']);
    // A higher threshold drops the near match.
    expect(findDuplicates(tasks, 'Fix login bug', undefined, 0.99)).toHaveLength(1);
  });
  it('an empty normalised title matches nothing', () => {
    expect(findDuplicates([task('!!!')], '???', undefined, 0.5)).toEqual([]);
  });
});

describe('repeatedCreate', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  it('returns the first task the same actor created with the same title inside the window', () => {
    const first = task('Fix login bug', { created_by: 'run:A', created_at: '2026-12-06T11:55:00.000Z' });
    const second = task('fix login bug', { created_by: 'run:A', created_at: '2026-12-06T11:58:00.000Z' });
    const otherRun = task('Fix login bug', { created_by: 'run:B', created_at: '2026-12-06T11:50:00.000Z' });
    const old = task('Fix login bug', { created_by: 'run:A', created_at: '2026-12-06T11:00:00.000Z' });
    expect(repeatedCreate([second, otherRun, old, first], 'run:A', 'Fix Login Bug', 600, now)?.id).toBe(first.id);
    expect(repeatedCreate([old], 'run:A', 'Fix login bug', 600, now)).toBeUndefined();
    expect(repeatedCreate([first], 'run:A', 'Fix login bug', 0, now)).toBeUndefined();
    expect(repeatedCreate([first], 'run:A', 'Another title', 600, now)).toBeUndefined();
  });
});
