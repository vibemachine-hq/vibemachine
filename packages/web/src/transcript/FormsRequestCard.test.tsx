import { ChatRequestFormSpec, ChatRequestPlanSpec, ChatRequestQuestionsSpec, type ChatRequest } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ChatRequestCard } from './ChatRequestCard.js';
import { formAnswerBody, initialForm, missingFields } from './FormRequestCard.js';
import { previewDiff } from './OwnerActionRequestCard.js';
import { diffFileOf, sideBySide } from './DiffRequestCard.js';
import { initialPlan, invalidItems, planAnswerBody } from './PlanRequestCard.js';
import { initialQuestions, missingQuestions, questionsAnswerBody } from './QuestionsRequestCard.js';

const questions = ChatRequestQuestionsSpec.parse({
  title: 'Deploy setup',
  text: 'Before the **first** deploy.',
  questions: [
    {
      id: 'strategy',
      question: 'How to roll out?',
      options: ['blue-green', { value: 'rolling', description: 'one host at a time' }],
      recommended: 'rolling',
    },
    { id: 'checks', question: 'Which checks?', options: ['smoke', 'load'], multi: true, required: true },
    { id: 'notes', question: 'Anything else? 何か他に？' },
  ],
});

const form = ChatRequestFormSpec.parse({
  title: 'Deploy target',
  fields: [
    { id: 'host', label: 'Host', type: 'text', required: true, placeholder: 'web-1' },
    { id: 'port', label: 'Port', type: 'number', integer: true, default: 22 },
    { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'], default: 'staging' },
    { id: 'regions', label: 'Regions', type: 'select', options: ['eu', 'us'], multi: true },
    { id: 'dry', label: 'Dry run first', type: 'toggle', default: true },
    { id: 'node', label: 'Build on', type: 'node' },
    { id: 'key', label: 'Key file', type: 'file', required: true, accept: '.pem' },
  ],
  submit_label: 'Save target',
});

const req = (over: Partial<ChatRequest>): ChatRequest => ({
  id: '01M96Z0000000000000000000A',
  project_id: '01M96Z0000000000000000000P',
  run_id: '01M96Z0000000000000000000R',
  kind: 'questions',
  spec: questions,
  state: 'pending',
  answer: null,
  summary: null,
  resolved_by: null,
  delivered_to: null,
  created_by: 'controller:01M96Z0000000000000000000P',
  created_at: '2026-12-06T12:00:00.000Z',
  resolved_at: null,
  expires_at: '2026-12-13T12:00:00.000Z',
  ...over,
});

const render = (r: ChatRequest) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatRequestCard request={r} />
    </QueryClientProvider>,
  );

describe('questions window (VM-996)', () => {
  it('shows every question with its options, the recommended one marked and preselected, Other and a submit', () => {
    const html = render(req({}));
    expect(html).toContain('data-kind="questions"');
    expect(html).toContain('How to roll out?');
    expect(html).toContain('one host at a time');
    expect(html).toContain('Recommended');
    expect(html).toMatch(/type="radio"[^>]*checked=""/);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('Other:');
    expect(html).toContain('何か他に？');
    expect(html).toContain('Submit answers');
    expect(html).toContain('Required: Which checks?');
  });

  it('builds the answer: picks, Other, unanswered left out; required ones block the submit', () => {
    const state = initialQuestions(questions);
    expect(state.strategy?.selected).toEqual(['rolling']);
    expect(missingQuestions(questions, state).map((q) => q.id)).toEqual(['checks']);
    state.checks = { selected: ['smoke', 'load'], otherOn: true, other: '  a11y ' };
    state.strategy = { selected: [], otherOn: true, other: '' };
    expect(missingQuestions(questions, state)).toEqual([]);
    expect(questionsAnswerBody(questions, state)).toEqual({
      answers: { checks: { selected: ['smoke', 'load'], other: 'a11y' } },
    });
  });

  it('afterwards: one line and each question with its answer', () => {
    const html = render(
      req({
        state: 'answered',
        answer: { answers: { checks: { selected: ['smoke'], other: 'a11y' } } },
        summary: 'checks: smoke, Other: a11y · 2 unanswered',
      }),
    );
    expect(html).toContain('answered: checks: smoke, Other: a11y');
    expect(html).toContain('smoke, Other: a11y');
    expect(html).toContain('unanswered');
    expect(html).not.toContain('Submit answers');
  });
});

describe('form window (VM-996)', () => {
  it('shows typed fields: text, number, select, checkboxes, a toggle, a picker and a file input', () => {
    const html = render(req({ kind: 'form', spec: form }));
    expect(html).toContain('data-kind="form"');
    expect(html).toContain('placeholder="web-1"');
    expect(html).toContain('type="number"');
    expect(html).toContain('<select');
    expect(html).toContain('role="switch"');
    expect(html).toContain('Loading…');
    expect(html).toContain('type="file"');
    expect(html).toContain('accept=".pem"');
    expect(html).toContain('Save target');
    expect(html).toContain('Required: Host, Key file');
  });

  it('builds the body: defaults, numbers as numbers, empty fields left out, files under files', () => {
    const values = initialForm(form);
    expect(values).toEqual({ host: '', port: '22', env: 'staging', regions: [], dry: true, node: '' });
    expect(missingFields(form, values, {}).map((f) => f.id)).toEqual(['host', 'key']);
    values.host = 'web-1';
    const files = { key: { name: 'id.pem', mime: 'application/x-pem-file', data: 'aGk=', size: 2 } };
    expect(missingFields(form, values, files)).toEqual([]);
    expect(formAnswerBody(form, values, files)).toEqual({
      values: { host: 'web-1', port: 22, env: 'staging', dry: true },
      files: { key: { name: 'id.pem', mime: 'application/x-pem-file', data: 'aGk=' } },
    });
  });

  it('afterwards: the values with labels, files as attached', () => {
    const html = render(
      req({
        kind: 'form',
        spec: form,
        state: 'answered',
        answer: {
          values: {
            host: 'web-1',
            dry: false,
            key: { name: 'id.pem', mime: 'text/plain', size: 2048, attachment: 'key-id.pem' },
          },
        },
        summary: 'Host: web-1',
      }),
    );
    expect(html).toContain('Host: </span>');
    expect(html).toContain('id.pem (2 KB, attached)');
    expect(html).toContain('>no<');
  });
});

describe('owner action window (VM-998)', () => {
  const action = {
    title: 'Remove push_public from gates',
    method: 'PATCH',
    path: '/projects/shop/config',
    body: { gates: { push_public: null } },
    what: 'Deletes the **push_public** gate.',
    why: 'Pushes to the mirror need no approval any more.',
    risk: 'high',
    diff: ' gates:\n-  push_public: owner\n+  (none)',
  };

  it('shows what, why, the risk, a diff preview and the exact call; Apply and Reject', () => {
    const html = render(req({ kind: 'owner_action', spec: action }));
    expect(html).toContain('data-kind="owner_action"');
    expect(html).toContain('high risk');
    expect(html).toContain('push_public');
    expect(html).toContain('Pushes to the mirror need no approval');
    expect(html).toContain('PATCH /api/v1/projects/shop/config');
    expect(html).toContain('+1');
    expect(html).toContain('Apply');
    expect(html).toContain('Reject…');
  });

  it('afterwards one line; a failed call shows its error', () => {
    const html = render(
      req({
        kind: 'owner_action',
        spec: action,
        state: 'answered',
        answer: { decision: 'failed', status: 409, error: { code: 'conflict', message: 'version mismatch' } },
        summary: 'failed: PATCH /projects/shop/config → 409 conflict: version mismatch',
      }),
    );
    expect(html).toContain('answered: failed: PATCH');
    expect(html).toContain('version mismatch');
    expect(html).not.toContain('Reject…');
  });

  it('previews unified diffs as they are and other text line by line', () => {
    expect(previewDiff('a\n+b\n-c\n', '/config')).toEqual([
      {
        path: '/config',
        status: 'M',
        lines: [
          { k: 'ctx', s: 'a' },
          { k: 'add', s: 'b' },
          { k: 'del', s: 'c' },
        ],
        add: 1,
        del: 1,
      },
    ]);
    const unified = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n';
    expect(previewDiff(unified, '/config')[0]).toMatchObject({ path: 'x', add: 1, del: 1 });
  });
});

describe('plan window (VM-999)', () => {
  const plan = ChatRequestPlanSpec.parse({
    title: 'Paging for the runs list',
    items: [
      {
        id: 'api',
        kind: 'task',
        title: 'Cursor paging for GET /runs',
        fields: [
          { key: 'type', value: 'feature', options: ['feature', 'bug'] },
          { key: 'priority', value: 1 },
          { key: 'milestone', value: 'M5', readonly: true },
        ],
      },
      { id: 'lane', kind: 'lane', title: 'Open lane W "Paging"', checked: false },
      { id: 'mem', kind: 'memory', title: 'Decision: cursor paging everywhere', details: 'Same for **tasks**.' },
    ],
  });

  it('lists the items with checkboxes, kinds and fields; Apply selected counts them', () => {
    const html = render(req({ kind: 'plan', spec: plan }));
    expect(html).toContain('data-kind="plan"');
    expect(html).toContain('aria-label="Include: Cursor paging for GET /runs"');
    expect(html).toContain('>Lane<');
    expect(html).toContain('priority: <span class="text-tx2">1<');
    expect(html).toContain('2 of 3 selected');
    expect(html).toContain('Apply selected (2)');
  });

  it('sends every item, edits only where changed; a number field without a number blocks it', () => {
    const state = initialPlan(plan);
    state.api = {
      ...state.api!,
      title: 'Cursor paging for GET /runs and /tasks',
      fields: { ...state.api!.fields, priority: '0' },
    };
    state.lane = { ...state.lane!, checked: true };
    state.mem = { ...state.mem!, checked: false };
    expect(invalidItems(plan, state)).toEqual([]);
    expect(planAnswerBody(plan, state)).toEqual({
      items: [
        { id: 'api', approved: true, title: 'Cursor paging for GET /runs and /tasks', fields: { priority: 0 } },
        { id: 'lane', approved: true },
        { id: 'mem', approved: false },
      ],
    });
    state.api = { ...state.api!, fields: { ...state.api!.fields, priority: 'high' } };
    expect(invalidItems(plan, state)).toEqual(['api']);
  });

  it('afterwards: approved items with their results, declined ones struck through', () => {
    const html = render(
      req({
        kind: 'plan',
        spec: plan,
        state: 'answered',
        answer: {
          approved: [
            { id: 'api', kind: 'task', title: 'Cursor paging', fields: {}, edited: ['title'] },
            { id: 'mem', kind: 'memory', title: 'Decision: cursor paging everywhere', fields: {}, edited: [] },
          ],
          declined: ['lane'],
          results: [{ item: 'api', status: 'applied', ref: 'VM-1200' }],
        },
        summary: '2 of 3 approved (1 edited) · 1 applied',
      }),
    );
    expect(html).toContain('created VM-1200');
    expect(html).toContain('edited title');
    expect(html).toContain('waiting for the session');
    expect(html).toContain('line-through');
  });
});

describe('diff window (VM-1000)', () => {
  const spec = {
    title: 'Gates of shop',
    target: 'config',
    subject: 'gates of project shop',
    format: 'yaml',
    before: 'gates:\n  deploy: owner\n  push_public: owner\n',
    after: 'gates:\n  deploy: owner\n',
    risk: 'medium',
    apply: { method: 'PATCH', path: '/projects/shop/config', body: { gates: { push_public: null } } },
  };

  it('shows the subject, the risk, who applies it, the diff and Apply/Reject', () => {
    const html = render(req({ kind: 'diff', spec }));
    expect(html).toContain('data-kind="diff"');
    expect(html).toContain('gates of project shop');
    expect(html).toContain('medium risk');
    expect(html).toContain('Apply makes PATCH /api/v1/projects/shop/config with your rights');
    expect(html).toContain('push_public: owner');
    expect(html).toContain('aria-label="Diff view"');
    expect(html).toContain('Reject…');
    const plain = render(req({ kind: 'diff', spec: { ...spec, apply: undefined } }));
    expect(plain).toContain('the session makes the change and reports the result here');
  });

  it('pairs removed and added lines side by side', () => {
    const file = diffFileOf({ before: 'a\nb\nc', after: 'a\nB\nc\nd', subject: 'x' });
    expect([file.add, file.del, file.status]).toEqual([2, 1, 'M']);
    const rows = sideBySide(file.lines);
    expect(rows.map((r) => [r.left?.s ?? null, r.right?.s ?? null])).toEqual([
      ['a', 'a'],
      ['b', 'B'],
      ['c', 'c'],
      [null, 'd'],
    ]);
  });

  it('afterwards the outcome line, a failed call with its error', () => {
    const html = render(
      req({
        kind: 'diff',
        spec,
        state: 'answered',
        answer: { decision: 'failed', status: 409, error: { code: 'conflict', message: 'stale version' } },
        summary: 'failed: PATCH /projects/shop/config → 409 conflict: stale version',
      }),
    );
    expect(html).toContain('answered: failed');
    expect(html).toContain('stale version');
  });
});
