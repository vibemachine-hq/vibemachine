/**
 * Repository settings of GitHub (VM-3118, VM-3189): the neutral model on `PATCH /repos/:owner/:repo`, the topics call,
 * the Actions permissions, variables and secrets, and the repo's own rulesets (not those of its organisation).
 * GitHub answers a PATCH that names one thing it refuses by changing nothing, and some switches a plan lacks with a 200
 * that keeps the old value. So refused settings are found by sending them one by one, and every answer is compared
 * with what was asked.
 */
import type {
  RepoRulesetSpec,
  RepoSettingChanges,
  RepoSettingFailure,
  RepoSettingKey,
  RepoSettingState,
  RepoSettingValue,
} from '@vibem/shared';
import {
  plainField,
  readFields,
  repoOrNull,
  sameValue,
  SettingsReader,
  SettingsWriter,
  writeFields,
  type HostFields,
  type HostObject,
  type Reason,
  type RepoCall,
} from './host-settings.js';
import { GitProviderError } from './provider.js';

const VISIBILITY: HostFields = {
  visibility: {
    read: (repo) => {
      if (typeof repo.visibility === 'string') return repo.visibility;
      return typeof repo.private === 'boolean' ? (repo.private ? 'private' : 'public') : undefined;
    },
    write: (visibility) => ({ visibility }),
  },
};
const FIELDS: HostFields = {
  description: plainField('description', 'text'),
  homepage: plainField('homepage', 'text'),
  issues: plainField('has_issues', 'switch'),
  wiki: plainField('has_wiki', 'switch'),
  discussions: plainField('has_discussions', 'switch'),
  merge_commit: plainField('allow_merge_commit', 'switch'),
  squash_merge: plainField('allow_squash_merge', 'switch'),
  rebase_merge: plainField('allow_rebase_merge', 'switch'),
  delete_branch_on_merge: plainField('delete_branch_on_merge', 'switch'),
};
/** In the repository object, but changed by a call of their own. */
const TOPICS: HostFields = {
  topics: {
    read: (repo) => (Array.isArray(repo.topics) ? repo.topics.map(String).sort() : undefined),
    write: (names) => ({ names }),
  },
};

/** Settings of the Actions permissions, by the call (below `/actions/permissions`) that has them. */
const CI_FIELDS = {
  '': { ci_enabled: 'enabled', ci_allowed_actions: 'allowed_actions' },
  '/selected-actions': {
    ci_allow_host_actions: 'github_owned_allowed',
    ci_allow_verified_actions: 'verified_allowed',
    ci_allowed_patterns: 'patterns_allowed',
  },
  '/workflow': {
    ci_token_permissions: 'default_workflow_permissions',
    ci_may_approve_pull_requests: 'can_approve_pull_request_reviews',
  },
} as const satisfies Record<string, Partial<Record<RepoSettingKey, string>>>;
type CiCall = keyof typeof CI_FIELDS;
const CI_CALLS = Object.keys(CI_FIELDS) as CiCall[];
const ciFields = (call: CiCall) => CI_FIELDS[call] as Partial<Record<RepoSettingKey, string>>;

/** The value of one field of an Actions permissions answer; lists sorted. */
function ciValue(answer: HostObject, field: string): RepoSettingValue | undefined {
  const v = answer[field];
  if (Array.isArray(v)) return v.map(String).sort();
  return typeof v === 'string' || typeof v === 'boolean' ? v : undefined;
}

/** GitHub's words, and the permission to add when they say that the credential lacks one. */
const reason: Reason = (err, permission) => {
  const lacks = err.status === 404 || /not accessible by|must have admin/i.test(err.message);
  return lacks ? `${err.message}; the credential needs the repository permission '${permission}'` : err.message;
};

/** Every item of a counted list (`{total_count, <key>: []}`); variables come at most 30 to a page. */
async function listed<T>(call: RepoCall, path: string, key: string): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= 40; page++) {
    const r = await call('GET', `${path}?per_page=30&page=${page}`);
    const items = Array.isArray(r?.[key]) ? (r[key] as T[]) : [];
    out.push(...items);
    if (items.length < 30) break;
  }
  return out;
}

interface GhRuleset {
  id: number;
  name: string;
  target?: string | null;
  enforcement: string;
  bypass_actors?: { actor_id?: number | null; actor_type: string; bypass_mode?: string }[] | null;
  conditions?: Record<string, unknown> | null;
  rules?: { type: string; parameters?: Record<string, unknown> | null }[] | null;
}

/** A ruleset of GitHub's API without what belongs to this one repo (ids, dates, links). */
function rulesetSpec(r: GhRuleset): RepoRulesetSpec {
  return {
    name: r.name,
    target: (r.target ?? 'branch') as RepoRulesetSpec['target'],
    enforcement: r.enforcement as RepoRulesetSpec['enforcement'],
    // GitHub names the bypass list only to those who may change the ruleset.
    ...(r.bypass_actors
      ? {
          bypass_actors: r.bypass_actors.map((a) => ({
            actor_id: a.actor_id ?? null,
            actor_type: a.actor_type,
            bypass_mode: a.bypass_mode ?? 'always',
          })),
        }
      : {}),
    ...(r.conditions ? { conditions: r.conditions } : {}),
    rules: (r.rules ?? []).map((x) => ({ type: x.type, ...(x.parameters ? { parameters: x.parameters } : {}) })),
  };
}

/** The repo's own rulesets by name (GitHub allows 75 in a repo). */
const ownRulesets = async (call: RepoCall) =>
  (await call<{ id: number; name: string }[]>('GET', '/rulesets?includes_parents=false&per_page=100')) ?? [];

/** The settings, or null when the repo does not exist; with `only` no call is made for the others. */
export async function githubSettings(
  call: RepoCall,
  only?: readonly RepoSettingKey[],
): Promise<RepoSettingState[] | null> {
  const repo = await repoOrNull(call);
  if (!repo) return null;
  const reader = new SettingsReader(reason, only);
  readFields(
    reader,
    repo,
    { ...VISIBILITY, ...FIELDS, ...TOPICS },
    "GitHub shows it only to a credential that administers the repo ('Administration: read')",
  );

  let allowed: unknown;
  for (const path of CI_CALLS) {
    const fields = ciFields(path);
    const settings = Object.keys(fields) as RepoSettingKey[];
    if (path === '/selected-actions' && allowed !== 'selected') {
      if (reader.wants(...settings))
        reader.without('unreadable', settings, "GitHub has it only while the allowed actions are 'selected'");
      continue;
    }
    await reader.read(
      settings,
      'Administration: read',
      async () => {
        const answer = (await call('GET', `/actions/permissions${path}`)) ?? {};
        if (path === '') allowed = answer.allowed_actions;
        for (const setting of settings) {
          const value = ciValue(answer, fields[setting]!);
          if (value === undefined)
            reader.without('unreadable', [setting], 'GitHub does not show it while Actions are switched off');
          else reader.ok(setting, value);
        }
        // Whether the list of selected actions exists is in the first answer.
      },
      path === '' ? (Object.keys(CI_FIELDS['/selected-actions']) as RepoSettingKey[]) : [],
    );
  }
  await reader.read(['variables'], 'Variables: read', async () => {
    const list = await listed<{ name: string; value: string }>(call, '/actions/variables', 'variables');
    reader.ok('variables', Object.fromEntries(list.map((v) => [v.name, v.value])));
  });
  await reader.read(['secrets'], 'Secrets: read', async () => {
    const list = await listed<{ name: string }>(call, '/actions/secrets', 'secrets');
    reader.ok('secrets', list.map((s) => s.name).sort());
  });
  await reader.read(['rulesets'], 'Administration: read', async () => {
    const value: RepoRulesetSpec[] = [];
    for (const { id } of await ownRulesets(call)) {
      const r = await call<GhRuleset>('GET', `/rulesets/${id}`);
      if (r) value.push(rulesetSpec(r));
    }
    reader.ok('rulesets', value);
  });
  return reader.states;
}

/** GitHub takes a secret only encrypted for the repo's key, as a libsodium sealed box. */
async function sealed(value: string, key: string): Promise<string> {
  const { default: sodium } = await import('libsodium-wrappers');
  await sodium.ready;
  return Buffer.from(sodium.crypto_box_seal(value, Buffer.from(key, 'base64'))).toString('base64');
}

const NOT_KEPT =
  "GitHub accepted the request but kept the old value: the account's plan or a rule of its owner does not allow it";
const ADMIN = 'Administration: write';

/** Sends the named settings; the ones not in the answer were applied. */
export async function changeGithubSettings(changes: RepoSettingChanges, call: RepoCall): Promise<RepoSettingFailure[]> {
  const writer = new SettingsWriter(changes, reason, NOT_KEPT);
  const patch = (body: HostObject) => call('PATCH', '', body);
  // Visibility first: what a plan allows in a repo depends on it.
  await writeFields(writer, changes, VISIBILITY, ADMIN, patch);
  await writeFields(writer, changes, FIELDS, ADMIN, patch);
  await writeFields(writer, changes, TOPICS, ADMIN, async (body) => {
    const r = await call<{ names?: string[] }>('PUT', '/topics', body);
    return { topics: r?.names };
  });

  // The Actions permissions: a PUT replaces everything its call has and answers nothing, so read before and after.
  for (const path of CI_CALLS) {
    const fields = ciFields(path);
    const url = `/actions/permissions${path}`;
    await writer.group(Object.keys(fields) as RepoSettingKey[], ADMIN, async (settings) => {
      let now: HostObject = {};
      try {
        now = (await call('GET', url)) ?? {};
      } catch (err) {
        // The list of selected actions cannot be read before there is one; the PUT tells what is wrong.
        if (path !== '/selected-actions' || !(err instanceof GitProviderError) || err.status !== 409) throw err;
      }
      const { selected_actions_url: _url, ...kept } = now;
      await call('PUT', url, { ...kept, ...Object.fromEntries(settings.map((k) => [fields[k]!, changes[k]])) });
      const after = (await call('GET', url)) ?? {};
      for (const setting of settings) {
        const value = ciValue(after, fields[setting]!);
        if (value !== undefined && !sameValue(value, changes[setting] as RepoSettingValue)) writer.notKept({ setting });
      }
    });
  }

  await writer.each(writer.entries('variables'), 'Variables: write', async ({ name }) => {
    const value = changes.variables![name!];
    const url = `/actions/variables/${name}`;
    if (value === null) {
      await call('DELETE', url);
      return;
    }
    try {
      await call('PATCH', url, { name, value });
    } catch (err) {
      if (!(err instanceof GitProviderError) || err.status !== 404) throw err;
      await call('POST', '/actions/variables', { name, value });
    }
  });

  let key: { key: string; key_id: string } | undefined;
  await writer.each(writer.entries('secrets'), 'Secrets: write', async ({ name }) => {
    const value = changes.secrets![name!];
    const url = `/actions/secrets/${name}`;
    if (value === null || value === undefined) {
      await call('DELETE', url);
      return;
    }
    key ??= await call<{ key: string; key_id: string }>('GET', '/actions/secrets/public-key');
    if (!key?.key) throw new GitProviderError('invalid', 'GitHub gave no key to encrypt the secret with');
    await call('PUT', url, { encrypted_value: await sealed(value, key.key), key_id: key.key_id });
  });

  let ids: Map<string, number> | undefined;
  const specs = new Map((changes.rulesets ?? []).map((r) => [r.name, r]));
  await writer.each(
    [...specs.keys()].map((name) => ({ setting: 'rulesets', name })),
    ADMIN,
    async (t) => {
      const spec = specs.get(t.name!)!;
      ids ??= new Map((await ownRulesets(call)).map((r) => [r.name, r.id]));
      const id = ids.get(spec.name);
      const now = id
        ? await call<GhRuleset>('PUT', `/rulesets/${id}`, spec)
        : await call<GhRuleset>('POST', '/rulesets', spec);
      const types = (rules: { type: string }[]) =>
        rules
          .map((r) => r.type)
          .sort()
          .join();
      if (now && (now.enforcement !== spec.enforcement || types(now.rules ?? []) !== types(spec.rules)))
        writer.notKept(t);
    },
  );
  return writer.failures;
}
