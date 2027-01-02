/**
 * Repository settings of GitHub (VM-3118): the neutral model on `PATCH /repos/:owner/:repo` and the topics call.
 * GitHub answers a PATCH that names one thing it refuses by changing nothing, and some switches a plan lacks with a 200
 * that keeps the old value. So refused settings are found by sending them one by one, and every answer is compared
 * with what was asked.
 */
import type {
  RepoSettingFailure,
  RepoSettingKey,
  RepoSettings,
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
} as const satisfies Record<RepoSettingKey, string>;

type Repository = Record<string, unknown>;

/** The value as the neutral model has it; undefined = GitHub did not show it. */
function valueOf(repo: Repository, key: RepoSettingKey): RepoSettingValue | undefined {
  const v = repo[FIELDS[key]];
  if (key === 'description' || key === 'homepage') return v === null ? '' : typeof v === 'string' ? v : undefined;
  if (key === 'topics') return Array.isArray(v) ? v.map(String).sort() : undefined;
  if (key === 'visibility') {
    if (typeof v === 'string') return v;
    return typeof repo.private === 'boolean' ? (repo.private ? 'private' : 'public') : undefined;
  }
  return typeof v === 'boolean' ? v : undefined;
}

export function githubSettings(repo: Repository): RepoSettingState[] {
  return (Object.keys(FIELDS) as RepoSettingKey[]).map((setting) => {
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

/** What the calls below need of the provider. */
export interface GitHubSettingsCalls {
  patch(body: Repository): Promise<Repository>;
  /** Replaces the topics; answers the new list. */
  topics(names: string[]): Promise<string[]>;
}

const NOT_KEPT =
  "GitHub accepted the request but kept the old value: the account's plan or a rule of its owner does not allow it";
const same = (a: RepoSettingValue, b: RepoSettingValue) => JSON.stringify(a) === JSON.stringify(b);

/** Sends the named settings; the ones not in the answer were applied. */
export async function changeGithubSettings(
  changes: RepoSettings,
  calls: GitHubSettingsCalls,
): Promise<RepoSettingFailure[]> {
  const failures: RepoSettingFailure[] = [];
  let down: string | null = null;
  const fail = (settings: RepoSettingKey[], err: unknown) => {
    if (!(err instanceof GitProviderError)) throw err;
    // No clear answer: the change may have been made, and asking on makes no sense.
    const unclear = err.code === 'unavailable';
    if (unclear) down = err.message;
    for (const setting of settings)
      failures.push({ setting, outcome: unclear ? 'failed' : 'refused', reason: err.message });
  };
  const send = async (settings: RepoSettingKey[]) => {
    const repo = await calls.patch(Object.fromEntries(settings.map((k) => [FIELDS[k], changes[k]])));
    for (const setting of settings) {
      const now = valueOf(repo, setting);
      if (now !== undefined && !same(now, changes[setting]!))
        failures.push({ setting, outcome: 'refused', reason: NOT_KEPT });
    }
  };
  /** All in one request, or one by one when GitHub refuses it. */
  const group = async (settings: RepoSettingKey[]) => {
    if (!settings.length) return;
    try {
      await send(settings);
    } catch (err) {
      if (settings.length === 1 || !(err instanceof GitProviderError) || err.code === 'unavailable') {
        fail(settings, err);
        return;
      }
      for (const [i, one] of settings.entries()) {
        try {
          await send([one]);
        } catch (e) {
          fail([one], e);
        }
        if (down) {
          skip(settings.slice(i + 1));
          return;
        }
      }
    }
  };
  const skip = (settings: RepoSettingKey[]) => {
    for (const setting of settings) failures.push({ setting, outcome: 'failed', reason: `not tried: ${down}` });
  };

  const named = (Object.keys(FIELDS) as RepoSettingKey[]).filter((k) => changes[k] !== undefined);
  // Visibility first: what a plan allows in a repo depends on it. Then what is switched on before what is switched off:
  // GitHub wants at least one merge method at any time.
  const rest = named
    .filter((k) => k !== 'visibility' && k !== 'topics')
    .sort((a, b) => Number(changes[a] === false) - Number(changes[b] === false));
  const steps: [RepoSettingKey[], () => Promise<void>][] = [
    [named.filter((k) => k === 'visibility'), () => group(['visibility'])],
    [rest, () => group(rest)],
    [
      named.filter((k) => k === 'topics'),
      async () => {
        try {
          const now = (await calls.topics(changes.topics!)).sort();
          if (!same(now, changes.topics!)) failures.push({ setting: 'topics', outcome: 'refused', reason: NOT_KEPT });
        } catch (err) {
          fail(['topics'], err);
        }
      },
    ],
  ];
  for (const [settings, run] of steps) {
    if (!settings.length) continue;
    if (down) skip(settings);
    else await run();
  }
  return failures;
}
