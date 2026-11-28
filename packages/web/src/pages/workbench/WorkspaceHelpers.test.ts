// Workspace terminal helpers (task 497): the controller request built from the terminal's history.
import { describe, expect, it } from 'vitest';
import { dockerfileRequest } from './WorkspaceHelpers.js';

describe('dockerfileRequest (task 497)', () => {
  it('names the terminal and branch, asks for a reviewable Dockerfile change, lists the commands in a code block', () => {
    const text = dockerfileRequest({ id: '01M8T00000000000000000ABCD', branch: 'vibem/term-x' }, [
      'apt-get install -y jq',
      'pip install ruff',
    ]);
    expect(text).toContain('workspace terminal 0000abcd (branch vibem/term-x)');
    expect(text).toContain('.vibemachine/Dockerfile');
    expect(text).toContain('review');
    expect(text).toMatch(/```sh\napt-get install -y jq\npip install ruff\n```$/);
  });
});
