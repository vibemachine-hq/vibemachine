// Automations UI (task 357): conditions as text, action summaries, execution results, the action form.
import { describe, expect, it } from 'vitest';
import { actionOf, ruleSecrets, withSecretInput } from './AutomationsPanel.js';
import { actionSummary, executionResult, formatConditions, parseConditions, TEMPLATES } from './model.js';

const blank = {
  title: '',
  body: '',
  priority: '',
  urgency: 'normal',
  mode: '',
  url: '',
  secret: '',
  command: '',
  timeout: '',
  environment: '',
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

  it('summarises actions and execution results', () => {
    expect(actionSummary({ kind: 'deploy', environment: 'dev' })).toBe('deploy dev');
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
    expect(actionOf('deploy', { ...blank, environment: 'Prod' }).problem).toMatch(/environment/);
    expect(actionOf('start_run', { ...blank, mode: 'test' }).action).toEqual({ kind: 'start_run', mode: 'test' });
    expect(TEMPLATES.map((t) => t.rule.then.kind)).toEqual(['deploy', 'inbox', 'webhook']);
  });
});

describe('webhook signing secret (VM-82)', () => {
  it('a pasted value replaces the stored name on save; other inputs and kinds pass through', () => {
    const hook = actionOf('webhook', { ...blank, url: 'https://h.example/x', secret: 'AUTOMATION_A_HMAC' }).action!;
    expect(withSecretInput(hook, null)).toEqual(hook);
    expect(withSecretInput(hook, { value: 'k-123' })).toEqual({ ...hook, secret: { value: 'k-123' } });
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
