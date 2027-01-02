/** Repository settings of Bitbucket Cloud (VM-3190). CI secrets are its secured pipeline variables. */
import type { RepoSettingChanges, RepoSettingFailure, RepoSettingKey, RepoSettingState } from '@vibem/shared';
import {
  plainField,
  readFields,
  readVariableList,
  RefusedSetting,
  repoOrNull,
  SettingsReader,
  SettingsWriter,
  writeFields,
  writeVariableList,
  type HostFields,
  type Reason,
  type RepoCall,
  type VariableList,
} from './host-settings.js';
import { GitProviderError } from './provider.js';

const FIELDS: HostFields = {
  visibility: {
    read: (r) => (typeof r.is_private === 'boolean' ? (r.is_private ? 'private' : 'public') : undefined),
    write: (v) => {
      if (v === 'internal') throw new RefusedSetting("Bitbucket has no visibility 'internal'");
      return { is_private: v === 'private' };
    },
  },
  description: plainField('description', 'text'),
  issues: plainField('has_issues', 'switch'),
  wiki: plainField('has_wiki', 'switch'),
};
const CI: HostFields = { ci_enabled: plainField('enabled', 'switch') };

const ADMIN = 'an admin of the repo and the permission to administer repositories';
const PIPELINES = 'an admin of the repo and the permission to edit pipeline variables';
const reason: Reason = (err, need) =>
  err.status === 404 || err.code === 'unauthorized' ? `${err.message}; it takes ${need}` : err.message;

interface BbVariable {
  uuid: string;
  key: string;
  value?: string;
  secured?: boolean;
}

function variables(call: RepoCall): VariableList {
  const base = '/pipelines_config/variables';
  return {
    async list() {
      const out: BbVariable[] = [];
      for (let page = 1; page <= 40; page++) {
        const r = await call<{ values?: BbVariable[]; next?: string }>('GET', `${base}?pagelen=100&page=${page}`);
        out.push(...(r?.values ?? []));
        if (!r?.next) break;
      }
      return out.map((v) => {
        const secret = v.secured === true;
        return { name: v.key, id: v.uuid, secret, ...(secret ? {} : { value: v.value ?? '' }) };
      });
    },
    async create(key, value, secured) {
      return (await call<BbVariable>('POST', base, { key, value, secured }))?.uuid ?? '';
    },
    async update(v, value) {
      await call('PUT', `${base}/${encodeURIComponent(v.id)}`, { key: v.name, value, secured: v.secret });
    },
    async remove(v) {
      await call('DELETE', `${base}/${encodeURIComponent(v.id)}`);
    },
  };
}

export async function bitbucketSettings(
  call: RepoCall,
  only?: readonly RepoSettingKey[],
): Promise<RepoSettingState[] | null> {
  const repo = await repoOrNull(call);
  if (!repo) return null;
  const reader = new SettingsReader(reason, only);
  readFields(reader, repo, FIELDS, 'Bitbucket does not show it');
  reader.without(
    'unsupported',
    ['merge_commit', 'squash_merge', 'rebase_merge', 'delete_branch_on_merge'],
    "Bitbucket's API has no such setting for the repo; change it in the repo's settings at Bitbucket",
  );
  reader.without(
    'unsupported',
    [
      'homepage',
      'topics',
      'discussions',
      'ci_allowed_actions',
      'ci_allow_host_actions',
      'ci_allow_verified_actions',
      'ci_allowed_patterns',
      'ci_token_permissions',
      'ci_may_approve_pull_requests',
    ],
    'Bitbucket has no such setting',
  );
  reader.without(
    'unsupported',
    ['rulesets'],
    "Bitbucket has branch restrictions instead of rulesets; VibeMachine sets them with the repo's push rules",
  );
  await reader.read(['ci_enabled'], ADMIN, async () => {
    try {
      readFields(reader, (await call('GET', '/pipelines_config')) ?? {}, CI, 'Bitbucket does not show it');
    } catch (err) {
      // A repo whose Pipelines were never switched on has no configuration yet; the repo itself was just read.
      if (!(err instanceof GitProviderError) || err.status !== 404) throw err;
      reader.ok('ci_enabled', false);
    }
  });
  await readVariableList(reader, PIPELINES, variables(call));
  return reader.states;
}

export async function changeBitbucketSettings(
  changes: RepoSettingChanges,
  call: RepoCall,
): Promise<RepoSettingFailure[]> {
  const writer = new SettingsWriter(
    changes,
    reason,
    'Bitbucket accepted the request but kept the old value: the workspace, the project or the plan does not allow it',
  );
  await writeFields(writer, changes, FIELDS, ADMIN, (body) => call('PUT', '', body));
  await writeFields(writer, changes, CI, ADMIN, (body) => call('PUT', '/pipelines_config', body));
  await writeVariableList(writer, changes, PIPELINES, variables(call));
  return writer.failures;
}
