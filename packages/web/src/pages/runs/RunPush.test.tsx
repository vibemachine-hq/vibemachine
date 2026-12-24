// "Push the branch now" (VM-2829): the result per repo, a refused push as an error, who may push.
import type { RunPushResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PushResultView, pushRefusal } from './RunPush.js';

const repo = { branch: 'vibem/run-1', sha: 'abcdef0123456', commits: 0, error: null };
const result = (repos: unknown[]) => ({ run_id: 'r', at: '2026-12-24T02:00:00.000Z', repos }) as RunPushResult;
const view = (repos: unknown[] | null, error: string | null = null, pending = false) =>
  renderToString(<PushResultView result={repos && result(repos)} pending={pending} error={error} />);

describe('PushResultView (VM-2829)', () => {
  it('says what became of each repo; a refused one is an error with the reason of the remote', () => {
    const html = view([
      { ...repo, repo: 'app', status: 'pushed', commits: 2 },
      { ...repo, repo: 'docs', status: 'up_to_date' },
      { ...repo, repo: 'tools', status: 'nothing', sha: null },
      { ...repo, repo: 'infra', status: 'error', error: 'remote rejected: protected branch hook declined' },
    ]);
    expect(html).toContain('Pushed 2 commits at abcdef0');
    expect(html).toContain('Up to date at abcdef0');
    expect(html).toContain('Nothing to push');
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toMatch(/role="alert"[^>]*>Refused: remote rejected: protected branch hook declined/);
  });

  it('shows the wait, a failed request and a run without a repo', () => {
    expect(view(null, null, true)).toContain('role="status"');
    expect(view(null, 'pushed less than a minute ago')).toMatch(/role="alert"[^>]*>Not pushed: pushed less than/);
    expect(view([])).toContain('no repo it may push to');
  });

  it('is for the owner, while the run is running', () => {
    expect(pushRefusal({ status: 'running' }, 'owner')).toBeNull();
    expect(pushRefusal({ status: 'running' }, 'controller')).toBe('Only the owner can do this.');
    expect(pushRefusal({ status: 'starting' }, 'owner')).toBe('Only while the run is running.');
  });
});
