// errorMessage (VM-656): server fragments become sentences, a leading identifier keeps its case.
import { describe, expect, it } from 'vitest';
import { errorMessage } from './api.js';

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
