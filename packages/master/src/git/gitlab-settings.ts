/**
 * Repository settings of GitLab (VM-3190). A feature there is `enabled`, `private` (members only) or `disabled`: on is
 * anything but `disabled`, and switching on what is on already sends nothing. CI secrets are masked variables.
 */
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
  type HostField,
  type HostFields,
  type Reason,
  type RepoCall,
  type VariableList,
} from './host-settings.js';
import { GitProviderError } from './provider.js';

const feature = (name: string): HostField => ({
  read: (p) => (typeof p[name] === 'string' ? p[name] !== 'disabled' : undefined),
  write: (on) => ({ [name]: on ? 'enabled' : 'disabled' }),
});

const FIELDS: HostFields = {
  visibility: {
    read: (p) => (typeof p.visibility === 'string' ? p.visibility : undefined),
    write: (visibility) => ({ visibility }),
  },
  description: plainField('description', 'text'),
  topics: {
    read: (p) => (Array.isArray(p.topics) ? p.topics.map(String).sort() : undefined),
    write: (topics) => ({ topics }),
  },
  issues: feature('issues_access_level'),
  wiki: feature('wiki_access_level'),
  squash_merge: {
    read: (p) => (typeof p.squash_option === 'string' ? p.squash_option !== 'never' : undefined),
    write: (on) => ({ squash_option: on ? 'default_off' : 'never' }),
  },
  delete_branch_on_merge: plainField('remove_source_branch_after_merge', 'switch'),
  ci_enabled: feature('builds_access_level'),
};

const NEED = 'the role Maintainer in the project and the token scope api';
const reason: Reason = (err, need) =>
  err.status === 404 || err.code === 'unauthorized' ? `${err.message}; it takes ${need}` : err.message;

interface GlVariable {
  key: string;
  value?: string | null;
  masked?: boolean;
  hidden?: boolean;
  environment_scope?: string;
}

/** The project's variables for every environment; the ones of a single environment are not in the model. */
function variables(call: RepoCall): VariableList {
  const at = (key: string) => `/variables/${key}?filter%5Benvironment_scope%5D=*`;
  return {
    async list() {
      const out: GlVariable[] = [];
      for (let page = 1; page <= 40; page++) {
        const items = (await call<GlVariable[]>('GET', `/variables?per_page=100&page=${page}`)) ?? [];
        out.push(...items);
        if (items.length < 100) break;
      }
      return out
        .filter((v) => (v.environment_scope ?? '*') === '*')
        .map((v) => {
          const secret = v.masked === true || v.hidden === true;
          // GitLab shows the value of a masked variable to a maintainer: it goes no further than this line.
          return { name: v.key, id: v.key, secret, ...(secret ? {} : { value: v.value ?? '' }) };
        });
    },
    async create(key, value, secret) {
      // `hidden` is known since GitLab 17.4; an older one ignores it and masks the value in job logs.
      const masked = secret ? { masked: true, masked_and_hidden: true } : {};
      try {
        await call('POST', '/variables', { key, value, raw: true, ...masked });
      } catch (err) {
        throw secret ? maskable(err) : err;
      }
      return key;
    },
    async update(v, value) {
      try {
        await call('PUT', at(v.id), { value });
      } catch (err) {
        throw v.secret ? maskable(err) : err;
      }
    },
    async remove(v) {
      await call('DELETE', at(v.id));
    },
  };
}

function maskable(err: unknown): unknown {
  return err instanceof GitProviderError && err.code === 'invalid'
    ? new RefusedSetting(
        `${err.message}; GitLab masks only a value of at least 8 characters on one line, without spaces`,
      )
    : err;
}

export async function gitlabSettings(
  call: RepoCall,
  only?: readonly RepoSettingKey[],
): Promise<RepoSettingState[] | null> {
  const project = await repoOrNull(call);
  if (!project) return null;
  const reader = new SettingsReader(reason, only);
  readFields(reader, project, FIELDS, `GitLab shows it only to ${NEED}`);
  reader.without(
    'unsupported',
    ['merge_commit', 'rebase_merge'],
    'GitLab has one merge method for the project, not a switch for each',
  );
  reader.without(
    'unsupported',
    [
      'homepage',
      'discussions',
      'ci_allowed_actions',
      'ci_allow_host_actions',
      'ci_allow_verified_actions',
      'ci_allowed_patterns',
      'ci_token_permissions',
      'ci_may_approve_pull_requests',
    ],
    'GitLab has no such setting',
  );
  reader.without(
    'unsupported',
    ['rulesets'],
    "GitLab has protected branches and tags instead of rulesets; VibeMachine sets the branch ones with the repo's push rules",
  );
  await readVariableList(reader, NEED, variables(call));
  return reader.states;
}

export async function changeGitlabSettings(changes: RepoSettingChanges, call: RepoCall): Promise<RepoSettingFailure[]> {
  const writer = new SettingsWriter(
    changes,
    reason,
    'GitLab accepted the request but kept the old value: the group, the instance or the plan does not allow it',
  );
  await writeFields(writer, changes, FIELDS, NEED, (body) => call('PUT', '', body));
  await writeVariableList(writer, changes, NEED, variables(call));
  return writer.failures;
}
