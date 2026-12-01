import { describe, expect, it } from 'vitest';
import { commitScopes, uiReason } from './browser-gate.js';

describe('UI task detection (task VM-161)', () => {
  it('reads conventional-commit scopes', () => {
    expect(commitScopes('feat(web): board filters (VM-12)')).toEqual(['web']);
    expect(commitScopes('fix(web,master)!: x')).toEqual(['web', 'master']);
    expect(commitScopes('docs: readme')).toEqual([]);
    expect(commitScopes(undefined)).toEqual([]);
  });

  it('a UI label or a UI-scoped commit naming the key makes a UI task', () => {
    const run = (message: string) => ({ commits: [{ repo: 'ws', sha: 'abcdef123456', message }] });
    expect(uiReason({ key: 'VM-16', labels: ['UI'] }, [])).toBe('label UI');
    expect(uiReason({ key: 'VM-16', labels: [] }, [run('feat(web): chips (VM-16)')])).toBe('commit abcdef12 (web)');
    expect(uiReason({ key: 'VM-16', labels: [] }, [run('test(e2e): chips (VM-16)')])).toBe('commit abcdef12 (e2e)');
    // Another key (VM-161 is not VM-16), a non-UI scope, or no commits: not a UI task.
    expect(uiReason({ key: 'VM-16', labels: [] }, [run('feat(web): x (VM-161)')])).toBeNull();
    expect(uiReason({ key: 'VM-16', labels: ['backend'] }, [run('feat(master): x (VM-16)')])).toBeNull();
    expect(uiReason({ key: 'VM-16', labels: [] }, [])).toBeNull();
  });
});
