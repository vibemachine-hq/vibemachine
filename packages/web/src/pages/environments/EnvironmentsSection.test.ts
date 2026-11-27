// Environments UI (task 405): the card's state from the last deployment, commit lines, form checks before saving.
import { describe, expect, it } from 'vitest';
import { commitsLine, envState, formProblem } from './EnvironmentsSection.js';

describe('environments (task 405)', () => {
  it('names the state of an environment after its last deployment', () => {
    expect(envState(undefined).label).toBe('never deployed');
    expect(envState({ status: 'succeeded' })).toEqual({ label: 'healthy', tone: 'green' });
    expect(envState({ status: 'failed' }).tone).toBe('red');
    expect(envState({ status: 'pending_approval' }).label).toBe('waits for approval');
    expect(envState({ status: 'running' }).label).toBe('deploying');
  });

  it('shortens commits per repo', () => {
    expect(commitsLine({ workspace: 'a3f9c2e81b7d', web: '0123456789' })).toBe('workspace@a3f9c2e web@0123456');
    expect(commitsLine({})).toBe('');
  });

  it('says what keeps the form from saving', () => {
    const ok = { name: 'staging', url: 'https://s.example.com', health: '', timeout: '' };
    expect(formProblem(ok)).toBeNull();
    expect(formProblem({ ...ok, name: 'Staging' })).toMatch(/lower-case/);
    expect(formProblem({ ...ok, url: 'not-a-url' })).toMatch(/URL must start/);
    expect(formProblem({ ...ok, health: 'ftp://x' })).toMatch(/Health check URL/);
    expect(formProblem({ ...ok, timeout: '500' })).toMatch(/1–120/);
  });
});
