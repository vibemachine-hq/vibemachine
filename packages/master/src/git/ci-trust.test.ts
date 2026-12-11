// When CI output is trusted (task VM-1538): the project's own workflows on protected refs, not fork pull requests.
import { describe, expect, it } from 'vitest';
import { ciResultTrust, ciRunTrust, protectedRefs } from './ci-trust.js';

const refs = protectedRefs({ default_branch: 'develop', merge_to: 'develop' });
const run = (over: Record<string, unknown> = {}) => ({ id: '7', event: 'schedule', branch: 'develop', ...over });

describe('CI trust (VM-1538)', () => {
  it('protected refs: the default and merge branch plus main/master', () => {
    expect(refs).toEqual(['develop', 'main', 'master']);
    expect(protectedRefs({ default_branch: 'trunk', merge_to: 'next' })).toEqual(['trunk', 'next', 'main', 'master']);
  });

  it('trusts push, schedule and workflow_dispatch runs of the repo itself on protected branches and release tags', () => {
    for (const r of [
      run(),
      run({ event: 'push', branch: 'main', fork: false, actor: 'vibemachine-app[bot]' }),
      run({ event: 'workflow_dispatch', branch: 'develop' }),
      run({ event: 'push', branch: 'v0.5.0' }),
      run({ event: 'push', branch: 'v1.2.3-nightly.20261210' }),
    ]) {
      expect(ciRunTrust(r, refs).trusted, JSON.stringify(r)).toBe(true);
    }
    expect(ciRunTrust(run({ actor: 'owner' }), refs).reason).toBe('CI run 7: schedule on develop by owner');
  });

  it('does not trust fork pull requests, other events or unprotected refs, and says why', () => {
    expect(
      ciRunTrust(run({ event: 'pull_request', branch: 'patch-1', fork: true, head_repo: 'mallory/vm' }), refs),
    ).toEqual({ trusted: false, reason: 'CI run 7: pull_request from fork mallory/vm' });
    // A fork is untrusted whatever its event and ref (a fork's own branch may be called develop).
    expect(ciRunTrust(run({ event: 'push', fork: true }), refs).trusted).toBe(false);
    expect(ciRunTrust(run({ event: 'pull_request' }), refs)).toEqual({
      trusted: false,
      reason: 'CI run 7: pull_request on develop (only push, schedule and workflow_dispatch runs are trusted)',
    });
    for (const event of ['pull_request_target', 'issue_comment', 'workflow_run', '']) {
      expect(ciRunTrust(run({ event }), refs).trusted, event).toBe(false);
    }
    expect(ciRunTrust(run({ event: 'push', branch: 'feature/x' }), refs)).toEqual({
      trusted: false,
      reason: 'CI run 7: push on feature/x (not a protected branch or release tag)',
    });
    expect(ciRunTrust(run({ event: 'push', branch: 'vendor' }), refs).trusted).toBe(false);
  });

  it('judges an answer by every run in it', () => {
    const good = run();
    const bad = run({ id: '9', event: 'pull_request', branch: 'x', fork: true, head_repo: 'mallory/vm' });
    expect(ciResultTrust({ run: good, jobs: [] }, refs)).toEqual({
      trusted: true,
      reason: 'CI run 7: schedule on develop',
    });
    expect(ciResultTrust({ run: bad, jobs: [] }, refs).trusted).toBe(false);
    expect(ciResultTrust({ run: null, jobs: [] }, refs).trusted).toBe(true);
    expect(ciResultTrust(null, refs).trusted).toBe(true);
    expect(ciResultTrust(good, refs).trusted).toBe(true);
    expect(ciResultTrust([good, good], refs)).toEqual({
      trusted: true,
      reason: '2 CI runs, all push/schedule/dispatch on protected refs',
    });
    expect(ciResultTrust([good, bad], refs).reason).toBe('CI run 9: pull_request from fork mallory/vm');
    // Anything that is not a run as the provider answers it is untrusted.
    expect(ciResultTrust({ text: 'hello' }, refs).trusted).toBe(false);
    expect(ciResultTrust([good, 'x'], refs).trusted).toBe(false);
  });
});
