import { describe, expect, it } from 'vitest';
import type { Run, RunPushedTip } from '@vibem/shared';
import {
  gitStatusFromNode,
  gitStatusFromRun,
  pushedAfterExit,
  recordProxyPush,
  withPushedTip,
  type PushedRuns,
} from './git-status.js';

const RUN = '01M96DAB7Y703ZM363T6SGPC9B';
const BRANCH = `vibem/run-${RUN}`;
const [S1, S2, S3] = ['1', '2', '3'].map((c) => c.repeat(40)) as [string, string, string];
const tip = (sha: string, at = '2026-12-06T10:00:00.000Z', by: RunPushedTip['by'] = 'agent'): RunPushedTip => ({
  branch: BRANCH,
  sha,
  at,
  by,
});
const run = (over: Partial<Run> = {}) =>
  ({
    id: RUN,
    status: 'running',
    branches: {},
    commits: [],
    pushed: null,
    ended_at: null,
    ...over,
  }) as Run;
const node = (shas: string[], error: string | null = null) => ({
  repo: 'workspace',
  branch: BRANCH,
  commits: shas.length,
  sha: shas[0] ?? null,
  message: shas.length ? 'work' : null,
  shas,
  error,
});

describe('run git status (VM-944)', () => {
  it('before the first push every local commit is unpushed; after it only the newer ones', () => {
    const before = gitStatusFromNode(run(), [node([S2, S1])], '2026-12-06T10:00:00.000Z');
    expect(before).toMatchObject({ source: 'node', error: null, at: '2026-12-06T10:00:00.000Z' });
    expect(before.repos[0]).toEqual({
      repo: 'workspace',
      branch: BRANCH,
      commits: 2,
      sha: S2,
      message: 'work',
      pushed: null,
      unpushed: 2,
      error: null,
    });
    const after = gitStatusFromNode(run({ pushed: { workspace: tip(S1) } }), [node([S3, S2, S1])], 'now');
    expect(after.repos[0]).toMatchObject({ pushed: tip(S1), unpushed: 2, sha: S3 });
    expect(gitStatusFromNode(run({ pushed: { workspace: tip(S3) } }), [node([S3, S2])], 'x').repos[0]!.unpushed).toBe(
      0,
    );
    // A rewritten branch: the pushed tip is not among its commits.
    expect(gitStatusFromNode(run({ pushed: { workspace: tip(S1) } }), [node([S2])], 'x').repos[0]!.unpushed).toBeNull();
    expect(gitStatusFromNode(run(), [node([], 'rejected')], 'x').repos[0]).toMatchObject({
      unpushed: null,
      error: 'rejected',
    });
  });

  it('ended runs answer from their post-run git; nothing known is source none with the error', () => {
    expect(gitStatusFromRun(run(), 'node outdated')).toEqual({
      run_id: RUN,
      at: null,
      source: 'none',
      error: 'node outdated',
      repos: [],
    });
    const ended = run({
      status: 'succeeded',
      ended_at: '2026-12-06T11:00:00.000Z',
      branches: { workspace: BRANCH },
      commits: [
        { repo: 'workspace', sha: S2, message: 'second' },
        { repo: 'workspace', sha: S1, message: 'first' },
      ],
      pushed: { workspace: tip(S2, '2026-12-06T11:00:00.000Z', 'node') },
    });
    expect(gitStatusFromRun(ended).repos).toEqual([
      {
        repo: 'workspace',
        branch: BRANCH,
        commits: 2,
        sha: S2,
        message: 'second',
        pushed: tip(S2, '2026-12-06T11:00:00.000Z', 'node'),
        unpushed: 0,
        error: null,
      },
    ]);
    // A running run whose node could not answer: its recorded pushes still show.
    const r = gitStatusFromRun(run({ pushed: { workspace: tip(S1) } }), 'a push is in progress');
    expect(r).toMatchObject({ source: 'run', error: 'a push is in progress' });
    expect(r.repos[0]).toMatchObject({ branch: BRANCH, sha: S1, commits: 0, unpushed: 0, pushed: tip(S1) });
  });

  it('pushed tips: a newer tip replaces, an older one does not; post-run git pushed each named branch tip', () => {
    const first = withPushedTip(null, 'workspace', tip(S1, '2026-12-06T10:00:00.000Z'));
    const second = withPushedTip(first, 'workspace', tip(S2, '2026-12-06T10:05:00.000Z'));
    expect(second.workspace!.sha).toBe(S2);
    expect(withPushedTip(second, 'workspace', tip(S1, '2026-12-06T10:01:00.000Z')).workspace!.sha).toBe(S2);
    expect(
      pushedAfterExit(
        second,
        { workspace: BRANCH, lib: BRANCH },
        [
          { repo: 'lib', sha: S3, message: 'l' },
          { repo: 'workspace', sha: S3, message: 'w' },
          { repo: 'workspace', sha: S2, message: 'w0' },
        ],
        '2026-12-06T11:00:00.000Z',
      ),
    ).toEqual({
      workspace: tip(S3, '2026-12-06T11:00:00.000Z', 'node'),
      lib: tip(S3, '2026-12-06T11:00:00.000Z', 'node'),
    });
  });

  it('records accepted proxy pushes of a branch (agent or node), never refused ones or deletions', () => {
    const rows = new Map<string, Pick<Run, 'id' | 'pushed'>>([[RUN, { id: RUN, pushed: null }]]);
    let updates = 0;
    const runs: PushedRuns = {
      get: (id) => rows.get(id),
      update: (id, patch) => (updates++, rows.set(id, { ...rows.get(id)!, ...patch })),
    };
    const push = (over: object) => ({
      run_id: RUN,
      repo: 'workspace',
      result: 'ok',
      updates: [{ ref: `refs/heads/${BRANCH}`, new: S1 }],
      ...over,
    });
    recordProxyPush(runs, push({ result: 'refused' }), '2026-12-06T10:00:00.000Z');
    recordProxyPush(runs, push({ updates: [{ ref: `refs/heads/${BRANCH}`, new: '0'.repeat(40) }] }), 'x');
    recordProxyPush(runs, push({ updates: [{ ref: 'refs/tags/v1', new: S1 }] }), 'x');
    recordProxyPush(runs, push({ run_id: 'unknown' }), 'x');
    expect(updates).toBe(0);
    recordProxyPush(runs, push({}), '2026-12-06T10:00:00.000Z');
    expect(rows.get(RUN)!.pushed).toEqual({ workspace: tip(S1) });
    // The same tip again (the node's post-run push of the same commit) changes nothing.
    recordProxyPush(runs, push({ node: true }), '2026-12-06T10:01:00.000Z');
    expect(updates).toBe(1);
    recordProxyPush(
      runs,
      push({ node: true, updates: [{ ref: `refs/heads/${BRANCH}`, new: S2 }] }),
      '2026-12-06T10:02:00.000Z',
    );
    expect(rows.get(RUN)!.pushed!.workspace).toEqual(tip(S2, '2026-12-06T10:02:00.000Z', 'node'));
  });
});
