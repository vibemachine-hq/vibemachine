// errorMessage (VM-656): server fragments become sentences, a leading identifier keeps its case.
import { describe, expect, it } from 'vitest';
import { ApiError, errorField, errorMessage } from './api.js';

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
