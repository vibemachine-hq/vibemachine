import { describe, expect, it } from 'vitest';
import {
  ChatRequestFormInput,
  ChatRequestFormSpec,
  ChatRequestQuestionsAnswer,
  ChatRequestQuestionsSpec,
  checkFormInput,
  formAttachmentName,
  formSummary,
  questionsAnswerIssues,
  questionsSummary,
} from './chat-request-forms.js';
import { CHAT_REQUEST_KIND_RULES, chatRequestMessage } from './chat-request.js';

const questions = ChatRequestQuestionsSpec.parse({
  title: 'Deploy setup',
  questions: [
    {
      id: 'strategy',
      question: 'How?',
      options: ['blue-green', { value: 'rolling', description: 'one by one' }],
      recommended: 'rolling',
    },
    { id: 'checks', question: 'Which checks?', options: ['smoke', 'load', 'a11y'], multi: true, required: true },
    { id: 'notes', question: 'Anything else?' },
  ],
});

describe('questions spec (VM-996)', () => {
  it('fills defaults: options, single choice, Other on, optional', () => {
    expect(questions.questions[2]).toMatchObject({ options: [], multi: false, other: true, required: false });
  });

  it.each([
    [
      {
        questions: [
          { id: 'a', question: 'A' },
          { id: 'a', question: 'B' },
        ],
      },
      'duplicate id a',
    ],
    [{ questions: [{ id: 'a', question: 'A', options: ['x', 'x'] }] }, 'duplicate option'],
    [{ questions: [{ id: 'a', question: 'A', options: ['x'], recommended: 'y' }] }, 'y is not an option'],
    [
      { questions: [{ id: 'a', question: 'A', options: ['x', 'y'], recommended: ['x', 'y'] }] },
      'recommends one option',
    ],
    [{ questions: [{ id: 'a', question: 'A', other: false }] }, 'needs the free answer'],
    [{ questions: [{ id: 'A b', question: 'A' }] }, 'lowercase letters'],
    [{ questions: [] }, ''],
  ])('refuses %j', (body, message) => {
    const r = ChatRequestQuestionsSpec.safeParse({ title: 'T', ...body });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(message);
  });
});

describe('questions answers', () => {
  const issues = (answers: unknown) => questionsAnswerIssues(questions, ChatRequestQuestionsAnswer.parse({ answers }));

  it('takes picks, Other and left-out optional questions; drops empty answers', () => {
    const answer = ChatRequestQuestionsAnswer.parse({
      answers: { strategy: { other: 'canary' }, checks: { selected: ['smoke', 'load'] }, notes: { selected: [] } },
    });
    expect(questionsAnswerIssues(questions, answer)).toEqual([]);
    expect(Object.keys(answer.answers)).toEqual(['strategy', 'checks']);
    expect(questionsSummary(answer, questions)).toBe('strategy: Other: canary · checks: smoke, load · 1 unanswered');
  });

  it('refuses unknown options, two answers to a single choice, missing required and unknown questions', () => {
    expect(issues({ checks: { selected: ['smoke'] }, strategy: { selected: ['rolling'], other: 'x' } })).toEqual([
      'strategy: one answer only (an option or Other)',
    ]);
    expect(issues({ checks: { selected: ['fuzz'] } })).toEqual(['checks: fuzz is not an option']);
    expect(issues({})).toEqual(['checks: an answer is required']);
    expect(issues({ checks: { selected: ['smoke'] }, nope: { selected: ['x'] } })).toEqual(['nope: no such question']);
  });

  it('becomes a message with a summary line and the JSON', () => {
    const answer = { answers: { checks: { selected: ['smoke'] } } };
    const text = chatRequestMessage({ id: 'R1', kind: 'questions', spec: questions }, answer);
    expect(text.split('\n')[0]).toBe('[chat request R1 answered] Deploy setup → checks: smoke · 2 unanswered');
    expect(text).toContain('"kind": "questions"');
    expect(CHAT_REQUEST_KIND_RULES.questions.title(questions)).toBe('Deploy setup');
  });
});

const form = ChatRequestFormSpec.parse({
  title: 'Deploy target',
  fields: [
    { id: 'host', label: 'Host', type: 'text', required: true },
    { id: 'port', label: 'Port', type: 'number', integer: true, min: 1, max: 65535, default: 22 },
    { id: 'env', label: 'Environment', type: 'select', options: ['staging', 'production'] },
    { id: 'regions', label: 'Regions', type: 'select', options: ['eu', 'us'], multi: true },
    { id: 'dry', label: 'Dry run', type: 'toggle' },
    { id: 'node', label: 'Node', type: 'node' },
    { id: 'key', label: 'Key file', type: 'file', accept: '.pem' },
  ],
});

describe('form spec (VM-996)', () => {
  it.each([
    [{ id: 'a', label: 'A', type: 'select' }, 'a select needs options'],
    [{ id: 'a', label: 'A', type: 'text', options: ['x'] }, 'only a select has options'],
    [{ id: 'a', label: 'A', type: 'text', min: 1 }, 'only a number'],
    [{ id: 'a', label: 'A', type: 'number', min: 5, max: 1 }, 'min is above max'],
    [{ id: 'a', label: 'A', type: 'node', project: 'demo' }, 'only a repo picker'],
    [{ id: 'a', label: 'A', type: 'text', accept: '.pem' }, 'only a file field'],
    [{ id: 'a', label: 'A', type: 'number', default: 'x' }, 'does not fit a number'],
    [{ id: 'a', label: 'A', type: 'select', options: ['x'], default: 'y' }, 'does not fit a select'],
    [{ id: 'a', label: 'A', type: 'colour' }, ''],
  ])('refuses %j', (field, message) => {
    const r = ChatRequestFormSpec.safeParse({ title: 'T', fields: [field] });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(message);
  });
});

describe('form input', () => {
  const check = (input: unknown) => checkFormInput(form, ChatRequestFormInput.parse(input));
  const file = {
    name: 'id ed25519.pem',
    mime: 'application/x-pem-file',
    data: Buffer.from('hello').toString('base64'),
  };

  it('converts and trims values, leaves out empty optional fields, answers toggles, turns uploads into files', () => {
    const r = check({
      values: { host: ' web-1 ', port: '2222', env: 'staging', regions: ['eu', 'us'], node: 'n1', dry: '' },
      files: { key: file },
    });
    expect(r.issues).toEqual([]);
    expect(r.values).toEqual({
      host: 'web-1',
      port: 2222,
      env: 'staging',
      regions: ['eu', 'us'],
      dry: false,
      node: 'n1',
      key: { name: 'id ed25519.pem', mime: 'application/x-pem-file', size: 5, attachment: 'key-id ed25519.pem' },
    });
    expect(r.files).toEqual([{ field: 'key', attachment: { ...file, name: 'key-id ed25519.pem' } }]);
    expect(formSummary({ values: r.values }, form)).toBe(
      'Host: web-1 · Port: 2222 · Environment: staging · Regions: eu, us · Dry run: no · Node: n1 · Key file: id ed25519.pem (attached)',
    );
  });

  it('reports every wrong field', () => {
    const r = check({
      values: { port: '2.5', env: ['staging', 'production'], regions: ['asia'], extra: 'x', key: 'k' },
      files: { host: file },
    });
    expect(r.issues).toEqual([
      'extra: no such field',
      'host: only a file field takes a file',
      'host: a value is required',
      'port: a whole number is expected',
      'env: one option only',
      'regions: asia is not an option',
      'key: a file goes under files',
    ]);
    expect(check({ values: { host: 'h', port: 70000 } }).issues).toEqual(['port: at most 65535']);
    expect(check({ values: { host: 'h', port: 'abc' } }).issues).toEqual(['port: not a number']);
  });

  it('names attachments after their field', () => {
    expect(formAttachmentName('key', '../../etc/passwd')).toBe('key-passwd');
  });
});
