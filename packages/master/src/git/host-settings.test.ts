// What the recorded settings sequence (test/repo-settings-contract.ts, VM-3190) does not meet: states a host is rarely
// in, and a host that stops answering.
import { expect, it } from 'vitest';
import { changeBitbucketSettings } from './bitbucket-settings.js';
import { changeGiteaSettings, giteaSettings } from './gitea-settings.js';
import { changeGitlabSettings, gitlabSettings } from './gitlab-settings.js';
import type { HostObject, RepoCall } from './host-settings.js';
import { GitProviderError } from './provider.js';

type Answer = (method: string, path: string, body?: unknown) => unknown;
/** A scripted host; `writes` lists what was sent to change something. */
function host(answer: Answer) {
  const writes: string[] = [];
  const call = ((method: string, path: string, body?: unknown) => {
    if (method !== 'GET') writes.push(`${method} ${path} ${JSON.stringify(body ?? null)}`);
    return Promise.resolve().then(() => answer(method, path, body));
  }) as RepoCall;
  return { call, writes };
}
const gitea = (repo: HostObject) =>
  host((method, path, body) => (path === '' ? (method === 'PATCH' ? Object.assign(repo, body) : repo) : []));

it.each([
  ['public', 'public'],
  ['limited', 'internal'],
  ['private', 'internal'],
])('Gitea: a repo of a %s owner opens to %s and to nothing else', async (visibility, open) => {
  const t = gitea({ private: true, internal: false, owner: { visibility } });
  const other = open === 'public' ? 'internal' : 'public';
  const [refused] = await changeGiteaSettings({ visibility: other }, t.call, 'Gitea');
  expect(refused).toMatchObject({ setting: 'visibility', outcome: 'refused' });
  expect(t.writes).toEqual([]);
  expect(await changeGiteaSettings({ visibility: open as 'public' | 'internal' }, t.call, 'Gitea')).toEqual([]);
  const states = (await giteaSettings(t.call, 'Gitea', ['visibility']))!;
  expect(states.find((s) => s.setting === 'visibility')!.value).toBe(open);
});

it('Gitea: with pull requests off the merge methods are unreadable and refused, the rest is applied', async () => {
  const t = gitea({ has_pull_requests: false, allow_rebase: false, has_wiki: true });
  const states = (await giteaSettings(t.call, 'Forgejo', ['rebase_merge']))!;
  expect(states.find((s) => s.setting === 'rebase_merge')).toMatchObject({ state: 'unreadable', value: null });
  expect(await changeGiteaSettings({ rebase_merge: true, wiki: false }, t.call, 'Forgejo')).toEqual([
    { setting: 'rebase_merge', outcome: 'refused', reason: expect.stringContaining('pull requests') as string },
  ]);
  expect(t.writes).toEqual(['PATCH  {"has_wiki":false}']);
});

it('GitLab: variables of one environment stay out, a masked one shows no value', async () => {
  const t = host((_m, path) =>
    path === ''
      ? {}
      : [
          { key: 'A', value: '1', environment_scope: '*' },
          { key: 'A', value: '2', environment_scope: 'production' },
          { key: 'KEY', value: 'masked-value', masked: true, environment_scope: '*' },
        ],
  );
  const states = (await gitlabSettings(t.call, ['variables', 'secrets']))!;
  expect(states.find((s) => s.setting === 'variables')!.value).toEqual({ A: '1' });
  expect(states.find((s) => s.setting === 'secrets')!.value).toEqual(['KEY']);
  expect(JSON.stringify(states)).not.toContain('masked-value');
});

it.each([
  ['GitLab', changeGitlabSettings, [{ key: 'KEY', value: null, masked: true }]],
  ['Bitbucket', changeBitbucketSettings, { values: [{ uuid: '{1}', key: 'KEY', secured: true }] }],
] as const)('%s: a secret is not turned into a readable variable', async (_name, change, list) => {
  const t = host(() => list);
  expect(await change({ variables: { KEY: 'x' } }, t.call)).toEqual([
    { setting: 'variables', name: 'KEY', outcome: 'refused', reason: expect.stringContaining('CI secret') as string },
  ]);
  expect(t.writes).toEqual([]);
});

it('after an answer that is none the rest is not tried', async () => {
  const t = host((method) => {
    if (method === 'GET') return [];
    throw new GitProviderError('unavailable', 'GitLab unreachable');
  });
  const failures = await changeGitlabSettings({ wiki: true, variables: { A: '1', B: '2' } }, t.call);
  expect(failures.map((f) => [f.name ?? f.setting, f.outcome, f.reason])).toEqual([
    ['wiki', 'failed', 'GitLab unreachable'],
    ['A', 'failed', 'not tried: GitLab unreachable'],
    ['B', 'failed', 'not tried: GitLab unreachable'],
  ]);
  expect(t.writes).toHaveLength(1);
});
