// Automations UI (task 357): conditions as text, action summaries, execution results, the action form.
import { describe, expect, it } from 'vitest';
import { actionOf, executionsToday, ruleSecrets, withSecretInput } from './AutomationsPanel.js';
import { actionSummary, executionResult, formatConditions, parseConditions, TEMPLATES, whenInWords } from './model.js';

const blank = {
  title: '',
  body: '',
  priority: '',
  urgency: 'normal',
  mode: '',
  url: '',
  secret: '',
  timeout: '',
};

describe('automations UI (task 357)', () => {
  it('round-trips conditions as "path = value" lines, typed, lists by comma', () => {
    const parsed = parseConditions(
      'data.run.mode = dev\n\n data.run.status = succeeded, stopped \ndata.n = 3\nactor = null',
    );
    expect(parsed).toEqual({
      value: { 'data.run.mode': 'dev', 'data.run.status': ['succeeded', 'stopped'], 'data.n': 3, actor: null },
      error: null,
    });
    expect(parseConditions(formatConditions(parsed.value)).value).toEqual(parsed.value);
    expect(parseConditions('')).toEqual({ value: undefined, error: null });
    expect(parseConditions('mode dev').error).toMatch(/Line 1: write path = value/);
    expect(parseConditions('run.mode = dev').error).toMatch(/not an event path/);
    // An empty value is an error, not a match on '' (task 436).
    expect(parseConditions('data.run.mode =').error).toMatch(/Line 1: data.run.mode needs a value/);
    expect(parseConditions('data.run.mode = dev,').error).toMatch(/needs a value/);
  });

  it('an edit elsewhere keeps texts with commas, digits or nothing in them (VM-2616)', () => {
    const cond = { 'data.run.summary': 'done, but slow', 'data.task.key': '42', 'data.run.error': '' };
    expect(formatConditions(cond)).toBe(
      'data.run.summary = "done, but slow"\ndata.task.key = "42"\ndata.run.error = ""',
    );
    expect(parseConditions(formatConditions(cond))).toEqual({ value: cond, error: null });
  });

  it('an edit of one line keeps the type and text of the others; 2.10 and 0042 stay as typed (VM-2909)', () => {
    const cond = { 'data.key': '42', 'data.ok': 'true', 'data.title': ['a, b', '7'], 'data.n': 42 };
    expect(parseConditions(`${formatConditions(cond)}\ndata.version = 2.10\ndata.build = 0042`)).toEqual({
      value: { ...cond, 'data.version': '2.10', 'data.build': '0042' },
      error: null,
    });
  });

  it('counts the executions of today, with a + when a rule has more than were read (VM-2621)', () => {
    const at = (h: number, day = 24) => ({ started_at: new Date(2026, 11, day, h).toISOString() });
    const now = at(23).started_at;
    const ran = (n: number) => Array.from({ length: n }, () => at(12));
    expect(executionsToday([], now)).toBe('0');
    expect(executionsToday([[...ran(3), at(23, 23)], ran(4)], now)).toBe('7');
    expect(executionsToday([ran(20)], now)).toBe('20');
    expect(executionsToday([ran(21), ran(2)], now)).toBe('22+');
    // The viewer's day, not the UTC one: from local midnight on.
    expect(executionsToday([[at(23), at(0), at(23, 23)]], now)).toBe('2');
  });

  it('summarises actions and execution results', () => {
    expect(actionSummary({ kind: 'start_run', mode: 'test' })).toBe('start a test run');
    expect(actionSummary({ kind: 'start_run' })).toMatch(/scheduler picks/);
    expect(actionSummary({ kind: 'webhook', url: 'https://x.test/h', secret: 'S' })).toBe(
      'webhook https://x.test/h (signed)',
    );
    expect(executionResult({ status: 'failed', result: null, error: 'boom', project_id: null }).text).toBe('boom');
    expect(
      executionResult({
        status: 'skipped',
        result: { reason: 'max_per_hour', limit: 20 },
        error: null,
        project_id: null,
      }).text,
    ).toBe('over 20 per hour');
    expect(
      executionResult({ status: 'succeeded', result: { run_id: 'R1' }, error: null, project_id: 'P1' }).link,
    ).toEqual({ to: '/projects/P1/runs/R1', label: 'Run' });
    expect(
      executionResult({ status: 'running', result: { job_id: 'J1' }, error: null, project_id: null }).link?.to,
    ).toBe('/activity/jobs?job=J1');
  });

  it('builds the action from the form or says what is missing', () => {
    expect(actionOf('create_task', blank).problem).toMatch(/needs a title/);
    expect(actionOf('create_task', { ...blank, title: ' Fix {{run_id}} ', priority: '1' }).action).toEqual({
      kind: 'create_task',
      title: 'Fix {{run_id}}',
      priority: 1,
    });
    expect(actionOf('webhook', { ...blank, url: 'https://u:p@x.test' }).problem).toMatch(/No user:password/);
    expect(actionOf('webhook', { ...blank, url: 'https://x.test', timeout: '5' }).action).toEqual({
      kind: 'webhook',
      url: 'https://x.test',
      timeout_seconds: 5,
    });
    expect(actionOf('start_run', { ...blank, mode: 'test' }).action).toEqual({ kind: 'start_run', mode: 'test' });
    expect(TEMPLATES.map((t) => t.rule.then.kind)).toEqual(['inbox', 'webhook']);
  });
});

describe('webhook signing secret (VM-82)', () => {
  it('a pasted value replaces the stored name on save; other inputs and kinds pass through', () => {
    const hook = actionOf('webhook', { ...blank, url: 'https://h.example/x', secret: 'AUTOMATION_A_HMAC' }).action!;
    expect(withSecretInput(hook, null)).toEqual(hook);
    expect(withSecretInput(hook, { value: 'k-123' })).toEqual({ ...hook, secret: { value: 'k-123' } });
    expect(withSecretInput(hook, { secret: 'OTHER' })).toEqual({ ...hook, secret: { secret: 'OTHER' } });
    const task = actionOf('create_task', { ...blank, title: 'x' }).action!;
    expect(withSecretInput(task, { value: 'k' })).toEqual(task);
  });

  it('offers on delete only the secret created for this rule that nothing else uses', () => {
    const s = (name: string, created_for: string | null, used_by: { kind: string; id: string }[]) =>
      ({ name, created_for, used_by: used_by.map((u) => ({ ...u, label: u.id })) }) as never;
    expect(
      ruleSecrets('R1', [
        s('AUTOMATION_A_HMAC', 'automation:R1', [{ kind: 'automation', id: 'R1' }]),
        s('SHARED', 'automation:R1', [
          { kind: 'automation', id: 'R1' },
          { kind: 'automation', id: 'R2' },
        ]),
        s('BY_HAND', null, [{ kind: 'automation', id: 'R1' }]),
        s('OTHER', 'automation:R2', []),
      ]),
    ).toEqual(['AUTOMATION_A_HMAC']);
  });
});

describe('when a rule fires, in words (VM-2761)', () => {
  it('reads the common rules as a sentence', () => {
    const run = (cond?: Record<string, string | string[]>, event = 'run.ended') =>
      whenInWords({ events: [event], ...(cond ? { if: cond } : {}) });
    expect(run({ 'data.run.mode': 'dev', 'data.run.status': 'succeeded' })).toBe('after a dev run succeeded');
    expect(run({ 'data.run.mode': ['dev', 'test'], 'data.run.status': ['failed', 'lost'] })).toBe(
      'after a dev or test run failed or was lost',
    );
    expect(run()).toBe('after a run ended');
    expect(run({ 'data.run.mode': 'merge' }, 'run.started')).toBe('after a merge run started');
    expect(run({ 'data.task.status': 'in_review' }, 'task.updated')).toBe('when a task becomes in review');
    expect(run(undefined, 'repo.pushed')).toBe('on repo pushed');
  });

  it('keeps every condition the sentence does not cover', () => {
    expect(
      whenInWords({
        events: ['task.updated'],
        if: { 'data.task.status': 'done', 'data.task.type': 'bug', actor: null },
      }),
    ).toBe('when a task becomes done · if task type is bug and actor is none');
    expect(whenInWords({ events: ['run.ended'], if: { 'data.run.status': null } })).toBe(
      'after a run ended · if run status is none',
    );
    expect(whenInWords({ events: ['run.ended', 'task.updated'], if: { 'data.run.mode': 'dev' } })).toBe(
      'after a run ended or when a task changes · if run mode is dev',
    );
  });
});
