// Prompt and context assembly (task 46): order, determinism, budget, state cap, relevance.
import type { InboxItem, Memory, Task } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  WORKSHOP_NOTE,
  assembleContext,
  estimateTokens,
  relevantMemory,
  taskTerms,
  type ContextInput,
} from './context.js';

const id = (n: number) => `01M8000000000000000000${String(n).padStart(4, '0')}`;

const task = (over: Partial<Task> = {}): Task =>
  ({
    id: id(1),
    key: 'BB-7',
    title: 'Cart totals',
    description: 'Sum the cart.',
    acceptance: ['totals include tax', 'empty cart is 0'],
    status: 'ready',
    priority: 1,
    labels: ['cart'],
    handoff: 'Started the reducer; tests pending.',
    assumptions: [],
    ...over,
  }) as Task;

const mem = (n: number, over: Partial<Memory> = {}): Memory => ({
  id: id(100 + n),
  version: 1,
  project_id: id(99),
  kind: 'fact',
  title: `fact ${n}`,
  body: `body ${n}`,
  tags: [],
  task_ids: [],
  source: 'agent',
  created_at: `2026-11-26T00:${String(n).padStart(2, '0')}:00.000Z`,
  superseded_by: null,
  ...over,
});

const answer = (n: number, text: string): InboxItem =>
  ({
    id: id(200 + n),
    title: `Question ${n}`,
    answer: { option: null, text, by: 'owner', at: `2026-11-26T00:0${n}:00.000Z` },
  }) as InboxItem;

const input = (over: Partial<ContextInput> = {}): ContextInput => ({
  run: { id: 'RUN1', mode: 'dev' },
  project: { name: 'BB Loop', slug: 'bb-loop' },
  harness: '# Dev harness\nWork the task.',
  state: mem(0, { kind: 'state', title: 'state', body: 'Phase 2: checkout.' }),
  task: task(),
  answers: [answer(2, 'EUR'), answer(1, 'yes')],
  memory: [
    mem(1, { task_ids: [id(1)] }),
    mem(2, { tags: ['cart'] }),
    mem(3),
    mem(4, { kind: 'decision', title: 'use sqlite' }),
    mem(5, { superseded_by: id(1) }),
  ],
  lastSummary: mem(6, { kind: 'run_summary', body: 'Previous dev run added the cart model.' }),
  budgetTokens: 6000,
  ...over,
});

describe('test run review queue (task 532)', () => {
  it('lists the other review tasks after the task, with their acceptance, within the budget', () => {
    const queue = [
      task({ id: id(2), key: 'BB-8', title: 'Coupons', status: 'review', acceptance: ['10% off'] }),
      task({ id: id(3), key: 'BB-9', title: 'Shipping', status: 'review', acceptance: [] }),
    ];
    const a = assembleContext(input({ run: { id: 'RUN2', mode: 'test' }, task: task({ status: 'review' }), queue }));
    const q = a.sections.find((s) => s.name === 'queue');
    expect(q?.ids).toEqual(['BB-8', 'BB-9']);
    expect(a.prompt).toContain('## Also in review — verify these in this run too (2, oldest first)');
    expect(a.prompt).toContain('- BB-8 — Coupons\n  - 10% off');
    expect(a.prompt.indexOf('## Your task: BB-7')).toBeLessThan(a.prompt.indexOf('BB-8'));
    // Without a queue (dev runs) there is no such section.
    expect(assembleContext(input()).sections.some((s) => s.name === 'queue')).toBe(false);
  });
});

describe('assembleContext (task 46)', () => {
  it('orders harness → state → run → task → answers → summary → memory and is deterministic', () => {
    const a = assembleContext(input());
    expect(a.sections.map((s) => s.name)).toEqual(['harness', 'state', 'run', 'task', 'answers', 'summary', 'memory']);
    const order = ['# Dev harness', '## Project state', '## Run context', '## Your task: BB-7', '## Owner answers'];
    const at = order.map((h) => a.prompt.indexOf(h));
    expect(at.every((x, i) => x >= 0 && (i === 0 || x > at[i - 1]!))).toBe(true);
    expect(a.prompt).toContain('- totals include tax');
    expect(a.prompt).toContain('Handoff from the previous run:\nStarted the reducer');
    // Answers oldest first; memory: linked to the task, then by label, then decisions; no unrelated or superseded.
    expect(a.prompt.indexOf('→ yes')).toBeLessThan(a.prompt.indexOf('→ EUR'));
    expect(a.sections.find((s) => s.name === 'memory')!.ids).toEqual([id(101), id(102), id(104)]);
    expect(a.dropped).toEqual([]);
    expect(a.tokens).toBe(estimateTokens(a.prompt));
    // Same inputs → same prompt, whatever the input order.
    const b = assembleContext(
      input({ memory: [...input().memory].reverse(), answers: [...input().answers].reverse() }),
    );
    expect(b.prompt).toBe(a.prompt);
  });

  it('workshop chats get the earlier chats summaries instead of the last run summary (task 440)', () => {
    const ctx = assembleContext(
      input({
        run: { id: 'RUN1', mode: 'chat' },
        task: null,
        answers: [],
        recentSummaries: [
          mem(8, { kind: 'run_summary', title: 'chat AAAAAA: Clean up the TV', body: 'Ads off.' }),
          mem(7, { kind: 'run_summary', title: 'chat BBBBBB: Root it', body: 'Bootloader locked.' }),
        ],
      }),
    );
    const summary = ctx.sections.find((x) => x.name === 'summary')!;
    expect(summary.ids).toEqual([id(108), id(107)]);
    expect(ctx.prompt).toContain(
      '## Earlier chats in this workshop (newest first; more: `vibem memory ls --kind run_summary`)\n' +
        '#### chat AAAAAA: Clean up the TV (2026-11-26)\nAds off.\n' +
        '#### chat BBBBBB: Root it (2026-11-26)\nBootloader locked.',
    );
    expect(ctx.prompt).not.toContain('Previous dev run added the cart model.');
    // Without kind (products) no workshop note; workshops get it in the run context (task 442).
    expect(ctx.prompt).not.toContain(WORKSHOP_NOTE);
    const ws = assembleContext(input({ project: { name: 'TV', slug: 'tv', kind: 'workshop' } }));
    expect(ws.prompt).toContain(`(tv).\n${WORKSHOP_NOTE}`);
  });

  it('lists only open assumptions; answered ones are left to the owner answers (task 313)', () => {
    const a = assembleContext(
      input({
        task: task({
          assumptions: [
            'Assumed "red" for: Which color? (inbox X; open until answered)',
            'Answered: "blue" for: Size?',
          ],
        }),
      }),
    );
    expect(a.prompt).toContain('Open assumptions:\n- Assumed "red"');
    expect(a.prompt).not.toContain('Answered: "blue"');
    const none = assembleContext(input({ task: task({ assumptions: ['Answered: "blue" for: Size?'] }) }));
    expect(none.prompt).not.toContain('Open assumptions');
  });

  it('respects the dynamic budget: the task is cut to fit, lower-priority items are dropped and logged', () => {
    const long = 'x'.repeat(4000);
    const a = assembleContext(
      input({
        task: task({ description: long }),
        memory: Array.from({ length: 10 }, (_, i) => mem(i + 1, { task_ids: [id(1)], body: 'y'.repeat(200) })),
        budgetTokens: 500,
      }),
    );
    const dynamic = a.sections.filter((s) => ['run', 'task', 'answers', 'summary', 'memory'].includes(s.name));
    expect(dynamic.reduce((n, s) => n + s.tokens, 0)).toBeLessThanOrEqual(500);
    expect(a.sections.find((s) => s.name === 'task')).toMatchObject({ truncated: true, ids: ['BB-7'] });
    expect(a.prompt).toContain('… (truncated)');
    expect(a.dropped.length).toBeGreaterThan(0);
    // With room for everything nothing is dropped.
    expect(assembleContext(input({ budgetTokens: 100_000 })).dropped).toEqual([]);
  });

  it('caps the project state; falls back to a minimal instruction without a harness; merge rules follow the harness', () => {
    const a = assembleContext(
      input({
        state: mem(0, { kind: 'state', body: 'line\n'.repeat(5000) }),
        harness: null,
        mergeRules: '# Merge rules',
      }),
    );
    const state = a.sections.find((s) => s.name === 'state')!;
    expect(state.truncated).toBe(true);
    expect(state.tokens).toBeLessThanOrEqual(2_000 + 10);
    expect(a.prompt).toMatch(/^Pick the next task with `vibem next`/);
    expect(a.sections.map((s) => s.name).slice(0, 2)).toEqual(['harness', 'merge_rules']);
  });

  it('without a task: no task section and the newest memory', () => {
    const a = assembleContext(input({ task: null, answers: [] }));
    expect(a.sections.map((s) => s.name)).not.toContain('task');
    expect(relevantMemory(input().memory, null).map((m) => m.id)).toEqual([id(104), id(103), id(102), id(101)]);
  });
});

describe('taskTerms (task 164)', () => {
  it('code-looking tokens first, then frequent words (title weighted), no stopwords, capped', () => {
    const t = {
      title: 'Cart totals include tax',
      labels: ['checkout'],
      acceptance: ['the `computeTotals` result includes tax', 'cart_service keeps the cart'],
      description: 'See src/cart.ts for the totals.',
    };
    const terms = taskTerms(t);
    expect(terms.slice(0, 3)).toEqual(['computeTotals', 'cart_service', 'src/cart.ts']);
    expect(terms[3]).toBe('cart');
    expect(terms).not.toContain('the');
    expect(terms).not.toContain('tax'); // < 4 letters
    expect(terms.length).toBeLessThanOrEqual(8);
    expect(taskTerms(t, 2)).toEqual(['computeTotals', 'cart_service']);
    expect(taskTerms(null)).toEqual([]);
  });
});
