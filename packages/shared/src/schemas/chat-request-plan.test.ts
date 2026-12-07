import { describe, expect, it } from 'vitest';
import {
  ChatRequestPlanInput,
  ChatRequestPlanSpec,
  checkPlanInput,
  mergePlanResults,
  planSummary,
} from './chat-request-plan.js';

const spec = ChatRequestPlanSpec.parse({
  title: 'Plan',
  items: [
    {
      id: 'a',
      kind: 'task',
      title: 'Task A',
      fields: [
        { key: 'type', value: 'feature', options: ['feature', 'bug'] },
        { key: 'priority', value: 2 },
        { key: 'milestone', value: 'M1', readonly: true },
      ],
    },
    { id: 'b', kind: 'lane', title: 'Open lane W', checked: false },
    { id: 'c', kind: 'memory', title: 'Decision X', fields: [{ key: 'body', value: 'because', multiline: true }] },
  ],
});
const check = (items: unknown) => checkPlanInput(spec, ChatRequestPlanInput.parse({ items }));

describe('plan spec (VM-999)', () => {
  it('defaults: checked, no fields', () => {
    expect(spec.items[1]).toMatchObject({ checked: false, fields: [] });
    expect(spec.items[0]!.checked).toBe(true);
  });

  it.each([
    [
      [
        { id: 'a', kind: 'task', title: 'x' },
        { id: 'a', kind: 'task', title: 'y' },
      ],
      'duplicate id a',
    ],
    [
      [
        {
          id: 'a',
          kind: 'task',
          title: 'x',
          fields: [
            { key: 'k', value: 1 },
            { key: 'k', value: 2 },
          ],
        },
      ],
      'duplicate key',
    ],
    [[{ id: 'a', kind: 'task', title: 'x', fields: [{ key: 'k', value: 'z', options: ['y'] }] }], 'not an option'],
    [[{ id: 'a', kind: 'deploy', title: 'x' }], 'kind'],
  ])('refuses %j', (items, message) => {
    const r = ChatRequestPlanSpec.safeParse({ title: 'T', items });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(message);
  });
});

describe('plan answers', () => {
  it('takes the approved items with edits; left-out items are declined', () => {
    const r = check([
      { id: 'a', approved: true, title: 'Task A2', fields: { priority: 1, type: 'feature' } },
      { id: 'c', approved: true },
    ]);
    expect(r.issues).toEqual([]);
    expect(r.answer).toEqual({
      approved: [
        {
          id: 'a',
          kind: 'task',
          title: 'Task A2',
          fields: { type: 'feature', priority: 1, milestone: 'M1' },
          edited: ['title', 'priority'],
        },
        { id: 'c', kind: 'memory', title: 'Decision X', fields: { body: 'because' }, edited: [] },
      ],
      declined: ['b'],
    });
    expect(planSummary(r.answer)).toBe('2 of 3 approved (1 edited)');
  });

  it('refuses edits of another type, outside the options, of read-only fields and unknown items or fields', () => {
    expect(
      check([
        { id: 'a', approved: true, fields: { priority: 'high', type: 'epic', milestone: 'M2', nope: 1 } },
        { id: 'z', approved: true },
      ]).issues,
    ).toEqual([
      'z: no such item',
      'a.priority: a number is expected',
      'a.type: epic is not an option',
      'a.milestone: read-only',
      'a.nope: no such field',
    ]);
  });

  it('merges results by item, newest wins, approved items only, in plan order', () => {
    const { answer } = check([
      { id: 'a', approved: true },
      { id: 'c', approved: true },
    ]);
    const first = mergePlanResults(answer, [
      { item: 'c', status: 'failed', note: 'exists' },
      { item: 'a', status: 'applied', ref: 'VM-1' },
    ]);
    expect(first.issues).toEqual([]);
    const second = mergePlanResults(first.answer, [
      { item: 'c', status: 'applied', ref: 'mem-2' },
      { item: 'b', status: 'applied' },
    ]);
    expect(second.issues).toEqual(['b: not an approved item']);
    expect(second.answer.results).toEqual([
      { item: 'a', status: 'applied', ref: 'VM-1' },
      { item: 'c', status: 'applied', ref: 'mem-2' },
    ]);
    expect(planSummary(first.answer)).toBe('2 of 3 approved · 1 applied, 1 failed');
  });
});
