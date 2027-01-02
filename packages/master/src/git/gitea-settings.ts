/** Repository settings of Gitea and Forgejo (VM-3190); both have the same calls. */
import type { RepoSettingChanges, RepoSettingFailure, RepoSettingKey, RepoSettingState } from '@vibem/shared';
import {
  keysOf,
  plainField,
  readFields,
  RefusedSetting,
  repoOrNull,
  sameValue,
  SettingsReader,
  SettingsWriter,
  writeFields,
  type HostField,
  type HostFields,
  type HostObject,
  type Reason,
  type RepoCall,
} from './host-settings.js';
import { GitProviderError } from './provider.js';

/** What a repo that is not private is open to: as far as its owner is, so to the signed-in or the members at most. */
function openTo(repo: HostObject): 'internal' | 'public' {
  const owner = (repo.owner as { visibility?: string } | undefined)?.visibility;
  return repo.internal === true || owner === 'limited' || owner === 'private' ? 'internal' : 'public';
}

/** A merge method: with pull requests off they all read as off, and what is sent is dropped without a word. */
const mergeField = (name: string, host: string, now: HostObject): HostField => {
  const field = plainField(name, 'switch');
  const off = (repo: HostObject) => repo.has_pull_requests === false;
  return {
    read: (repo) => (off(repo) ? undefined : field.read(repo)),
    write: (value) => {
      if (off(now)) throw new RefusedSetting(`${host} keeps it only while pull requests are switched on in the repo`);
      return field.write(value);
    },
  };
};

/** `now`: the repo as it is, which decides what it may be changed to. */
const fields = (host: string, now: HostObject): HostFields => ({
  // First: what follows is then set in the repo as it will be.
  visibility: {
    read: (r) => (typeof r.private !== 'boolean' ? undefined : r.private ? 'private' : openTo(r)),
    write: (v) => {
      // Sent all the same, it would open the repo to others than asked for.
      if (v !== 'private' && v !== openTo(now))
        throw new RefusedSetting(
          `${host} opens a repo as far as its owner is visible: here it can be 'private' or '${openTo(now)}'`,
        );
      return { private: v === 'private' };
    },
  },
  description: plainField('description', 'text'),
  homepage: plainField('website', 'text'),
  issues: plainField('has_issues', 'switch'),
  wiki: plainField('has_wiki', 'switch'),
  merge_commit: mergeField('allow_merge_commits', host, now),
  squash_merge: mergeField('allow_squash_merge', host, now),
  rebase_merge: mergeField('allow_rebase', host, now),
  delete_branch_on_merge: mergeField('default_delete_branch_after_merge', host, now),
  ci_enabled: plainField('has_actions', 'switch'),
});

const MISSING: RepoSettingKey[] = [
  'discussions',
  'ci_allowed_actions',
  'ci_allow_host_actions',
  'ci_allow_verified_actions',
  'ci_allowed_patterns',
  'ci_token_permissions',
  'ci_may_approve_pull_requests',
];

const NEED = 'an admin of the repo and the token scope write:repository';
const reason: Reason = (err, need) =>
  err.status === 404 || err.code === 'unauthorized' ? `${err.message}; it takes ${need}` : err.message;

async function listed<T>(call: RepoCall, path: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 40; page++) {
    const items = (await call<T[]>('GET', `${path}?limit=50&page=${page}`)) ?? [];
    out.push(...items);
    // A server may be set to smaller pages than asked for.
    if (!items.length) break;
  }
  return out;
}

export async function giteaSettings(
  call: RepoCall,
  host: string,
  only?: readonly RepoSettingKey[],
): Promise<RepoSettingState[] | null> {
  const repo = await repoOrNull(call);
  if (!repo) return null;
  const reader = new SettingsReader(reason, only);
  readFields(
    reader,
    repo,
    fields(host, repo),
    `${host} does not show it: it takes ${NEED}, pull requests switched on for the merge methods, and a server that has the setting`,
  );
  reader.without('unsupported', MISSING, `${host} has no such setting`);
  reader.without(
    'unsupported',
    ['rulesets'],
    `${host} has branch and tag protections instead of rulesets; VibeMachine sets the branch ones with the repo's push rules`,
  );
  await reader.read(['topics'], NEED, async () => {
    const r = await call<{ topics?: string[] | null }>('GET', '/topics?limit=50');
    reader.ok('topics', (r?.topics ?? []).map(String).sort());
  });
  await reader.read(['variables'], NEED, async () => {
    const list = await listed<{ name: string; data?: string }>(call, '/actions/variables');
    const value: Record<string, string> = {};
    for (const { name, data } of list) {
      // The list leaves the values out (seen in Gitea 1.22 and Forgejo 9): an empty one is asked for by name.
      value[name] = data || ((await call<{ data?: string }>('GET', `/actions/variables/${name}`))?.data ?? '');
    }
    reader.ok('variables', value);
  });
  await reader.read(['secrets'], NEED, async () => {
    const list = await listed<{ name: string }>(call, '/actions/secrets');
    reader.ok('secrets', list.map((s) => s.name).sort());
  });
  return reader.states;
}

export async function changeGiteaSettings(
  changes: RepoSettingChanges,
  call: RepoCall,
  host: string,
): Promise<RepoSettingFailure[]> {
  const writer = new SettingsWriter(
    changes,
    reason,
    `${host} accepted the request but kept the old value: a setting of the server or of the repo's owner does not allow it`,
  );
  // Only its keys count while none of them is named.
  const named = keysOf(fields(host, {})).some((k) => changes[k] !== undefined);
  const now = named ? ((await call('GET', '')) ?? {}) : {};
  await writeFields(writer, changes, fields(host, now), NEED, (body) => call('PATCH', '', body));
  await writer.group(['topics'], NEED, async () => {
    await call('PUT', '/topics', { topics: changes.topics });
    const r = await call<{ topics?: string[] | null }>('GET', '/topics?limit=50');
    if (!sameValue((r?.topics ?? []).map(String).sort(), changes.topics!)) writer.notKept({ setting: 'topics' });
  });
  await writer.each(writer.entries('variables'), NEED, async ({ name }) => {
    const value = changes.variables![name!];
    const url = `/actions/variables/${name}`;
    if (value === null) {
      await call('DELETE', url);
      return;
    }
    try {
      await call('PUT', url, { value });
    } catch (err) {
      if (!(err instanceof GitProviderError) || err.status !== 404) throw err;
      await call('POST', url, { value });
    }
  });
  await writer.each(writer.entries('secrets'), NEED, async ({ name }) => {
    const value = changes.secrets![name!];
    const url = `/actions/secrets/${name}`;
    if (value === null) await call('DELETE', url);
    else await call('PUT', url, { data: value });
  });
  return writer.failures;
}
