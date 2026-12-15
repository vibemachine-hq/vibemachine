// errorMessage (VM-656): server fragments become sentences, a leading identifier keeps its case.
import { describe, expect, it } from 'vitest';
import { ApiError, errorField, errorMessage, plainIssue } from './api.js';

describe('errorMessage', () => {
  it('capitalises a plain fragment and ends it with a full stop', () => {
    expect(errorMessage(new Error('project not found'))).toBe('Project not found.');
    expect(errorMessage(new Error('Done!'))).toBe('Done!');
  });

  it('keeps a leading config key or path as written (VM-656)', () => {
    expect(
      errorMessage(
        new Error('controllers.allow_approvals: danger switches are turned on only with the owner password'),
      ),
    ).toBe('controllers.allow_approvals: danger switches are turned on only with the owner password.');
    expect(errorMessage(new Error('docs/SPEC.md is missing'))).toBe('docs/SPEC.md is missing.');
    expect(errorMessage(new Error('e2e failed'))).toBe('E2e failed.');
  });
});

describe('errorField (VM-2055)', () => {
  it('names the body field a 400 is about, from the schema issue path or details.field', () => {
    const issue = [{ instancePath: '/name', message: 'must NOT have more than 100 characters' }];
    expect(errorField(new ApiError(400, 'validation_failed', 'body/name must NOT have…', issue))).toBe('name');
    expect(errorField(new ApiError(400, 'validation_failed', 'x', [{ instancePath: '/git/remote' }]))).toBe('git');
    expect(errorField(new ApiError(400, 'validation_failed', 'x', { field: 'remote' }))).toBe('remote');
    // The API's own validation issues (`{ path: 'body.name' }`).
    const api = [{ path: 'body.name', message: 'Too big: expected string to have <=100 characters' }];
    expect(errorField(new ApiError(400, 'validation_failed', 'invalid request body', api))).toBe('name');
    expect(errorField(new ApiError(400, 'validation_failed', 'x', [{ path: 'body' }]))).toBeNull();
    // The body as a whole, another status or a plain error: no field to mark.
    expect(errorField(new ApiError(400, 'validation_failed', 'x', [{ instancePath: '' }]))).toBeNull();
    expect(errorField(new ApiError(500, 'internal', 'boom', { field: 'name' }))).toBeNull();
    expect(errorField(new Error('boom'))).toBeNull();
    expect(errorField(null)).toBeNull();
  });
});

describe('errorMessage of a refused field (VM-2096)', () => {
  const refused = (details: unknown, message = 'invalid request body') =>
    errorMessage(new ApiError(400, 'validation_failed', message, details));

  it('names the field and the reason the master gave instead of "Invalid request body."', () => {
    expect(
      refused([{ path: 'body.name', message: 'letters, digits, ".", "_" and "-", starting with a letter or digit' }]),
    ).toBe('Name: letters, digits, ".", "_" and "-", starting with a letter or digit.');
    expect(
      refused([
        {
          path: 'body.remote',
          message: 'expected an http(s) or ssh URL, user@host:path, or a provider ref like gitea:owner/repo',
        },
      ]),
    ).toBe('Remote: expected an http(s) or ssh URL, user@host:path, or a provider ref like gitea:owner/repo.');
  });

  it('puts raw schema messages in plain words and labels nested config keys', () => {
    expect(
      refused(
        [{ path: 'body.attachments.file_max_mb', message: 'Too big: expected number to be <=24' }],
        'invalid global config',
      ),
    ).toBe('File max mb: at most 24.');
    expect(
      refused([
        { path: 'body.name', message: 'Too big: expected string to have <=100 characters' },
        { path: 'body', message: 'unknown key "slug"' },
      ]),
    ).toBe('Name: at most 100 characters. Unknown key "slug".');
    expect(
      refused(
        [{ instancePath: '/steps/0/name', message: 'must NOT have more than 40 characters' }],
        'body/steps/0/name must NOT…',
      ),
    ).toBe('Name: must NOT have more than 40 characters.');
  });

  it('keeps a specific master message and adds the issues it does not repeat; plain errors stay as they were', () => {
    expect(
      refused([{ path: 'body.node', message: 'node is only for danger_mode' }], 'node is only for danger_mode'),
    ).toBe('Node: node is only for danger_mode.');
    expect(refused([{ path: 'query.group_by', message: 'unknown field x' }], 'cannot group runs by x')).toBe(
      'Cannot group runs by x. Group by: unknown field x.',
    );
    expect(refused({ reason: 'side_mode' }, 'start a side run instead')).toBe('Start a side run instead.');
    expect(errorMessage(new ApiError(409, 'conflict', 'name taken', [{ path: 'body.name', message: 'x' }]))).toBe(
      'Name taken.',
    );
    const many = [1, 2, 3, 4, 5].map((i) => ({ path: `body.f${i}`, message: 'required' }));
    expect(refused(many)).toBe('F1: required. F2: required. F3: required. (2 more)');
  });

  it('plainIssue', () => {
    expect(plainIssue('Too small: expected string to have >=1 characters')).toBe('must not be empty');
    expect(plainIssue('Too small: expected number to be >0')).toBe('more than 0');
    expect(plainIssue('Too small: expected number to be >=5')).toBe('at least 5');
    expect(plainIssue('Too big: expected array to have <=200 items')).toBe('at most 200 items');
    expect(plainIssue('Too big: expected string to have <=1 characters')).toBe('at most 1 character');
    expect(plainIssue('Invalid input: expected string, received undefined')).toBe('required');
    expect(plainIssue('Invalid input: expected number, received string')).toBe('must be a number');
    expect(plainIssue('Invalid input: expected int, received number')).toBe('must be a whole number');
    expect(plainIssue('Invalid option: expected one of "a"|"b"')).toBe('one of a, b');
    expect(plainIssue('letters and digits only')).toBe('letters and digits only');
  });
});
