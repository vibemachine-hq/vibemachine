import type { Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  draftOf,
  findDuplicates,
  findRedTestDuplicates,
  normalizeTitle,
  redTestLines,
  repeatedCreate,
  similarity,
  testRefs,
} from './duplicates.js';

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
    labels: [],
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

describe('testRefs (VM-1898)', () => {
  it('finds test file names without directories and quoted test titles', () => {
    const refs = testRefs(
      'packages/master/src/tasks/Service.test.ts and e2e/screens-inbox.spec.ts fail: "inbox swipe left opens the sheet"',
    );
    expect([...refs].sort()).toEqual([
      'file:screens-inbox.spec.ts',
      'file:service.test.ts',
      'name:inbox swipe left opens the sheet',
    ]);
    expect(testRefs('packages/master/test/gitea.it.test.ts').has('file:gitea.it.test.ts')).toBe(true);
  });
  it('ignores short quotes, paths and commands in quotes', () => {
    expect(testRefs(`'too short' "pnpm vitest run packages/master" 'packages/web/src/x.ts' plain words`).size).toBe(0);
  });
});

describe('findRedTestDuplicates (VM-1898)', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();

  it('matches open, review and recently done tasks naming the same test; old done and cancelled ones do not count', () => {
    const tasks = [
      task('Gate red: inbox-swipe.spec.ts times out', { type: 'bug', status: 'review' }),
      task('Fix flaky inbox-swipe.spec.ts', { type: 'bug', status: 'done', done_at: hoursAgo(10) }),
      task('inbox-swipe.spec.ts slow', { type: 'bug', status: 'done', done_at: hoursAgo(80) }),
      task('inbox-swipe.spec.ts again', { type: 'bug', status: 'cancelled' }),
      task('Unrelated feature', { type: 'feature' }),
    ];
    const found = findRedTestDuplicates(tasks, 'e2e red on develop', 'e2e/inbox-swipe.spec.ts fails at step 2', now);
    expect(found.map((c) => [c.key, c.status, c.shared])).toEqual([
      [tasks[0]!.key, 'review', ['file:inbox-swipe.spec.ts']],
      [tasks[1]!.key, 'done', ['file:inbox-swipe.spec.ts']],
    ]);
    expect(redTestLines(found)[0]).toBe(
      `${tasks[0]!.key} (review; same test file inbox-swipe.spec.ts): Gate red: inbox-swipe.spec.ts times out`,
    );
  });

  it('without a shared test, a similar title counts only against bug/test tasks', () => {
    const tasks = [
      task('Gate red: settings deep link test fails on develop', { type: 'bug', status: 'in_progress' }),
      task('Gate red: settings deep link test fails on develop now', { type: 'feature' }),
    ];
    const found = findRedTestDuplicates(tasks, 'Gate red: settings deep link test fails', undefined, now);
    expect(found.map((c) => c.key)).toEqual([tasks[0]!.key]);
    expect(redTestLines(found)[0]).toMatch(/similar title 0\.\d+/);
    expect(findRedTestDuplicates(tasks, 'Dark mode toggle flickers', undefined, now)).toEqual([]);
  });

  it('a CI task counts by the failing tests of the job logs in its handoff, not by passing or flaky ones (VM-1968)', () => {
    const handoff = [
      '## CI log of job 1',
      'Annotations (1):',
      '- failure e2e/screens-inbox.spec.ts:40 — e2e failed: [desktop] inbox',
      'Highlights:',
      '```',
      '  1 failed',
      '    [desktop] › e2e/screens-chat.spec.ts:24:1 › chat: controller chat ',
      '  1 flaky',
      '    [phone] › e2e/screens-flaky.spec.ts:9:1 › flaky one',
      '  74 passed (28.6m)',
      ' FAIL  packages/master/src/runs/service.test.ts > runs > starts',
      '```',
      'Failing tests: `e2e/screens-board.spec.ts:7`',
    ].join('\n');
    const ci = task('CI failed: Nightly gate on develop (workspace)', { type: 'bug', labels: ['ci'], handoff });
    const other = task('Notes', { type: 'feature', handoff });
    const tasks = [ci, other];
    for (const file of ['screens-chat', 'screens-inbox', 'screens-board']) {
      expect(findRedTestDuplicates(tasks, 'Composer race', `e2e/${file}.spec.ts:24 times out`, now)).toMatchObject([
        { key: ci.key, shared: [`file:${file}.spec.ts`] },
      ]);
    }
    expect(findRedTestDuplicates(tasks, 'Unit red', 'service.test.ts fails', now).map((c) => c.key)).toEqual([ci.key]);
    expect(findRedTestDuplicates(tasks, 'Composer race', 'e2e/screens-flaky.spec.ts:9', now)).toEqual([]);
  });
});
