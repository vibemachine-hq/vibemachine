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
import { GitProviderError } from './provider.js';

/** Setting → field of GitHub's repository object (topics are changed by a call of their own). */
const FIELDS = {
  description: 'description',
  homepage: 'homepage',
  topics: 'topics',
  visibility: 'visibility',
  issues: 'has_issues',
  wiki: 'has_wiki',
  discussions: 'has_discussions',
  merge_commit: 'allow_merge_commit',
  squash_merge: 'allow_squash_merge',
  rebase_merge: 'allow_rebase_merge',
  delete_branch_on_merge: 'delete_branch_on_merge',
} as const satisfies Partial<Record<RepoSettingKey, string>>;
type RepoField = keyof typeof FIELDS;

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

type Repository = Record<string, unknown>;

/** The value as the neutral model has it; undefined = GitHub did not show it. */
function valueOf(repo: Repository, key: RepoField): RepoSettingValue | undefined {
  const v = repo[FIELDS[key]];
  if (key === 'description' || key === 'homepage') return v === null ? '' : typeof v === 'string' ? v : undefined;
  if (key === 'topics') return Array.isArray(v) ? v.map(String).sort() : undefined;
  if (key === 'visibility') {
    if (typeof v === 'string') return v;
    return typeof repo.private === 'boolean' ? (repo.private ? 'private' : 'public') : undefined;
  }
  return typeof v === 'boolean' ? v : undefined;
}

function repositorySettings(repo: Repository): RepoSettingState[] {
  return (Object.keys(FIELDS) as RepoField[]).map((setting) => {
    const value = valueOf(repo, setting);
    return value === undefined
      ? {
          setting,
          state: 'unreadable',
          value: null,
          reason: "GitHub shows it only to a credential that administers the repo ('Administration: read')",
        }
      : { setting, state: 'ok', value, reason: null };
  });
}

/** A call to GitHub below `/repos/:owner/:repo`; it throws {@link GitProviderError}. */
export type GitHubRepoCall = <T = Repository>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<T | undefined>;

/** The value of one field of an Actions permissions answer; lists sorted. */
function ciValue(answer: Repository, field: string): RepoSettingValue | undefined {
  const v = answer[field];
  if (Array.isArray(v)) return v.map(String).sort();
  return typeof v === 'string' || typeof v === 'boolean' ? v : undefined;
}

/** GitHub's words, and the permission to add when they say that the credential lacks one. */
function reasonOf(err: GitProviderError, permission: string): string {
  const lacks = err.status === 404 || /not accessible by|must have admin/i.test(err.message);
  return lacks ? `${err.message}; the credential needs the repository permission '${permission}'` : err.message;
}

/** Every item of a counted list (`{total_count, <key>: []}`); variables come at most 30 to a page. */
async function listed<T>(call: GitHubRepoCall, path: string, key: string): Promise<T[]> {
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
const ownRulesets = async (call: GitHubRepoCall) =>
  (await call<{ id: number; name: string }[]>('GET', '/rulesets?includes_parents=false&per_page=100')) ?? [];

/** The settings, or null when the repo does not exist; with `only` no call is made for the others. */
export async function githubSettings(
  call: GitHubRepoCall,
  only?: readonly RepoSettingKey[],
): Promise<RepoSettingState[] | null> {
  let repo: Repository | undefined;
  try {
    repo = await call('GET', '');
  } catch (err) {
    if (err instanceof GitProviderError && err.status === 404) return null;
    throw err;
  }
  if (!repo) return null;
  const out = repositorySettings(repo);
  const wants = (keys: RepoSettingKey[]) => !only || keys.some((k) => only.includes(k));
  const unreadable = (settings: RepoSettingKey[], reason: string) => {
    for (const setting of settings) out.push({ setting, state: 'unreadable', value: null, reason });
  };
  /** One refused read leaves the others readable; no answer at all is the caller's error. */
  const read = async (settings: RepoSettingKey[], permission: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof GitProviderError) || err.code === 'unavailable') throw err;
      unreadable(settings, reasonOf(err, permission));
    }
  };

  let allowed: unknown;
  for (const path of CI_CALLS) {
    const fields = ciFields(path);
    const settings = Object.keys(fields) as RepoSettingKey[];
    // Whether the list of selected actions exists is in the first answer.
    if (!wants(settings) && !(path === '' && wants(Object.keys(CI_FIELDS['/selected-actions']) as RepoSettingKey[])))
      continue;
    if (path === '/selected-actions' && allowed !== 'selected') {
      unreadable(settings, "GitHub has it only while the allowed actions are 'selected'");
      continue;
    }
    await read(settings, 'Administration: read', async () => {
      const answer = (await call('GET', `/actions/permissions${path}`)) ?? {};
      if (path === '') allowed = answer.allowed_actions;
      for (const setting of settings) {
        const value = ciValue(answer, fields[setting]!);
        if (value === undefined) unreadable([setting], 'GitHub does not show it while Actions are switched off');
        else out.push({ setting, state: 'ok', value, reason: null });
      }
    });
  }
  if (wants(['variables']))
    await read(['variables'], 'Variables: read', async () => {
      const list = await listed<{ name: string; value: string }>(call, '/actions/variables', 'variables');
      const value = Object.fromEntries(list.map((v) => [v.name, v.value]));
      out.push({ setting: 'variables', state: 'ok', value, reason: null });
    });
  if (wants(['secrets']))
    await read(['secrets'], 'Secrets: read', async () => {
      const list = await listed<{ name: string }>(call, '/actions/secrets', 'secrets');
      out.push({ setting: 'secrets', state: 'ok', value: list.map((s) => s.name).sort(), reason: null });
    });
  if (wants(['rulesets']))
    await read(['rulesets'], 'Administration: read', async () => {
      const value: RepoRulesetSpec[] = [];
      for (const { id } of await ownRulesets(call)) {
        const r = await call<GhRuleset>('GET', `/rulesets/${id}`);
        if (r) value.push(rulesetSpec(r));
      }
      out.push({ setting: 'rulesets', state: 'ok', value, reason: null });
    });
  return out;
}

/** GitHub takes a secret only encrypted for the repo's key, as a libsodium sealed box. */
async function sealed(value: string, key: string): Promise<string> {
  const { default: sodium } = await import('libsodium-wrappers');
  await sodium.ready;
  return Buffer.from(sodium.crypto_box_seal(value, Buffer.from(key, 'base64'))).toString('base64');
}

const NOT_KEPT =
  "GitHub accepted the request but kept the old value: the account's plan or a rule of its owner does not allow it";
const same = (a: RepoSettingValue, b: RepoSettingValue) => JSON.stringify(a) === JSON.stringify(b);

/** Sends the named settings; the ones not in the answer were applied. */
export async function changeGithubSettings(
  changes: RepoSettingChanges,
  call: GitHubRepoCall,
): Promise<RepoSettingFailure[]> {
  const failures: RepoSettingFailure[] = [];
  let down: string | null = null;
  type Target = Pick<RepoSettingFailure, 'setting' | 'name'>;
  const fail = (targets: Target[], err: unknown, permission: string) => {
    if (!(err instanceof GitProviderError)) throw err;
    // No clear answer: the change may have been made, and asking on makes no sense.
    const unclear = err.code === 'unavailable';
    if (unclear) down = err.message;
    for (const t of targets)
      failures.push({ ...t, outcome: unclear ? 'failed' : 'refused', reason: reasonOf(err, permission) });
  };
  const skip = (targets: Target[]) => {
    for (const t of targets) failures.push({ ...t, outcome: 'failed', reason: `not tried: ${down}` });
  };
  const notKept = (t: Target) => failures.push({ ...t, outcome: 'refused', reason: NOT_KEPT });
  const targetsOf = (settings: RepoSettingKey[]): Target[] => settings.map((setting) => ({ setting }));

  /** Settings of one call: all in one request, or one by one when GitHub refuses it. */
  const group = async <K extends RepoSettingKey>(settings: K[], send: (settings: K[]) => Promise<void>) => {
    if (!settings.length) return;
    if (down) return skip(targetsOf(settings));
    try {
      await send(settings);
    } catch (err) {
      if (settings.length === 1 || !(err instanceof GitProviderError) || err.code === 'unavailable') {
        fail(targetsOf(settings), err, 'Administration: write');
        return;
      }
      for (const one of settings) {
        if (down) skip([{ setting: one }]);
        else
          try {
            await send([one]);
          } catch (e) {
            fail([{ setting: one }], e, 'Administration: write');
          }
      }
    }
  };
  /** Entries by name, each with a request of its own. */
  const each = async (targets: Target[], permission: string, send: (t: Target) => Promise<void>) => {
    for (const t of targets) {
      if (down) skip([t]);
      else
        try {
          await send(t);
        } catch (err) {
          fail([t], err, permission);
        }
    }
  };
  /** What is switched on before what is switched off: GitHub wants at least one merge method at any time. */
  const onFirst = <K extends RepoSettingKey>(settings: K[]) =>
    settings
      .filter((k) => changes[k] !== undefined)
      .sort((a, b) => Number(changes[a] === false) - Number(changes[b] === false));

  const patch = async (settings: RepoField[]) => {
    const repo = (await call('PATCH', '', Object.fromEntries(settings.map((k) => [FIELDS[k], changes[k]])))) ?? {};
    for (const setting of settings) {
      const now = valueOf(repo, setting);
      if (now !== undefined && !same(now, changes[setting]!)) notKept({ setting });
    }
  };
  // Visibility first: what a plan allows in a repo depends on it.
  await group(onFirst<RepoField>(['visibility']), patch);
  await group(onFirst((Object.keys(FIELDS) as RepoField[]).filter((k) => k !== 'visibility' && k !== 'topics')), patch);
  await group(onFirst<RepoField>(['topics']), async () => {
    const r = await call<{ names?: string[] }>('PUT', '/topics', { names: changes.topics });
    if (r?.names && !same([...r.names].sort(), changes.topics!)) notKept({ setting: 'topics' });
  });

  // The Actions permissions: a PUT replaces everything its call has and answers nothing, so read before and after.
  for (const path of CI_CALLS) {
    const fields = ciFields(path);
    const url = `/actions/permissions${path}`;
    await group(onFirst(Object.keys(fields) as RepoSettingKey[]), async (settings) => {
      let now: Repository = {};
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
        if (value !== undefined && !same(value, changes[setting] as RepoSettingValue)) notKept({ setting });
      }
    });
  }

  const named = (setting: 'variables' | 'secrets'): Target[] =>
    Object.keys(changes[setting] ?? {}).map((name) => ({ setting, name }));
  await each(named('variables'), 'Variables: write', async ({ name }) => {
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
  await each(named('secrets'), 'Secrets: write', async ({ name }) => {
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
  await each(
    [...specs.keys()].map((name) => ({ setting: 'rulesets', name })),
    'Administration: write',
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
      if (now && (now.enforcement !== spec.enforcement || types(now.rules ?? []) !== types(spec.rules))) notKept(t);
    },
  );
  return failures;
}
