/**
 * Issue intake rules (task VM-843, part VM-1225): what happens to a new issue of a synced repo — a task at once
 * (`auto`, in backlog or ready), an inbox card first (`confirm`: create / merge into a task / decline) or nothing
 * (`ignore`). Pure: the issue sync (VM-1227) feeds it the author's trust from the provider (VM-1226), how many issues
 * the author filed today and a possible duplicate among the open tasks.
 *
 * Order: the first rule that matches decides (none = ignore). Then the per-author daily limit (the repo owner is
 * exempt): over it `auto` asks first and `confirm` ignores. Last, a likely duplicate of an open task turns `auto` into
 * `confirm`, with the task offered for merging.
 */
import type {
  GitProvider,
  IssueAuthorInfo,
  IssueIntakeMode,
  IssueIntakeRule,
  IssueTrustLevel,
  ProviderIssue,
} from '@vibem/shared';
import { GitProviderError } from '../git/provider.js';

export interface IssueIntakeSettings {
  rules: readonly IssueIntakeRule[];
  rate_limit_per_day: number;
}

export interface IssueIntakeIssue {
  /** Repo name (`shop`) or full path (`acme/shop`); rules name either. */
  repo: string;
  /** Other names of the repo a rule may use (the VibeMachine repo name, the provider's short name). */
  repo_names?: readonly string[];
  labels: readonly string[];
  /** The author's trust as the provider reports it; null/undefined = unknown (counts as anyone). */
  trust?: IssueTrustLevel | null;
  /** The author's merged pull requests in the repo; unknown = 1 for a provider-reported contributor, else 0. */
  merged_prs?: number | null;
}

export interface IssueIntakeContext {
  /** Issues of this author taken in during the last 24 h, this one not counted. */
  author_issues_today: number;
  /** An open task this issue likely duplicates (its key), if any. */
  duplicate_of?: string | null;
}

export interface IssueIntakeDecision {
  mode: IssueIntakeMode;
  /** Where the task goes when it is created (auto, or confirm answered with create). */
  status: 'backlog' | 'ready';
  /** Index of the rule that matched; null = none. */
  rule: number | null;
  /** Why, in one line (shown on the inbox card and in the sync report). */
  reason: string;
  /** The open task offered for merging (confirm only). */
  duplicate_of?: string;
}

/** Gate of the issue intake's confirm card (task VM-1227): raised by the master only (the issue sync). */
export const ISSUE_INTAKE_GATE = 'issue_intake';

const RANK: Record<IssueTrustLevel, number> = { owner: 0, collaborator: 1, contributor: 2, anyone: 3 };

/** Merged pull requests of the author as far as known. */
function mergedPrs(issue: IssueIntakeIssue): number {
  return issue.merged_prs ?? (issue.trust === 'contributor' ? 1 : 0);
}

/** Whether the author is trusted at least as far as the rule asks. */
export function trustMatches(
  rule: Pick<IssueIntakeRule, 'trust' | 'min_merged_prs'>,
  issue: IssueIntakeIssue,
): boolean {
  const rank = RANK[issue.trust ?? 'anyone'];
  if (rule.trust === 'anyone') return true;
  if (rule.trust === 'contributor') return rank <= RANK.collaborator || mergedPrs(issue) >= (rule.min_merged_prs ?? 1);
  return rank <= RANK[rule.trust];
}

const lower = (s: string) => s.trim().toLowerCase();

/** Whether a rule matches the issue: trust, one of its labels, one of its repos. */
export function ruleMatches(rule: IssueIntakeRule, issue: IssueIntakeIssue): boolean {
  if (!trustMatches(rule, issue)) return false;
  if (rule.labels?.length) {
    const labels = new Set(issue.labels.map(lower));
    if (!rule.labels.some((l) => labels.has(lower(l)))) return false;
  }
  if (rule.repos?.length) {
    const names = [issue.repo, ...(issue.repo_names ?? [])].map(lower);
    if (!rule.repos.some((r) => names.some((repo) => repo === lower(r) || repo.endsWith(`/${lower(r)}`)))) return false;
  }
  return true;
}

function describe(rule: IssueIntakeRule, index: number): string {
  const parts = [
    `trust ${rule.trust}${rule.trust === 'contributor' ? ` (${rule.min_merged_prs ?? 1}+ merged PRs)` : ''}`,
  ];
  if (rule.labels?.length) parts.push(`labels ${rule.labels.join(', ')}`);
  if (rule.repos?.length) parts.push(`repos ${rule.repos.join(', ')}`);
  return `rule ${index + 1} (${parts.join('; ')})`;
}

/** The intake decision for a new issue. */
export function decideIssueIntake(
  settings: IssueIntakeSettings,
  issue: IssueIntakeIssue,
  context: IssueIntakeContext,
): IssueIntakeDecision {
  const index = settings.rules.findIndex((r) => ruleMatches(r, issue));
  if (index < 0) return { mode: 'ignore', status: 'backlog', rule: null, reason: 'no intake rule matches' };
  const rule = settings.rules[index]!;
  const status = rule.status ?? 'backlog';
  let mode: IssueIntakeMode = rule.mode;
  let reason = `${describe(rule, index)}: ${mode}`;
  if (mode === 'ignore') return { mode, status, rule: index, reason };
  const limit = settings.rate_limit_per_day;
  if (limit > 0 && issue.trust !== 'owner' && context.author_issues_today >= limit) {
    mode = mode === 'auto' ? 'confirm' : 'ignore';
    reason += `; the author filed ${context.author_issues_today} issues today (limit ${limit}): ${mode}`;
    if (mode === 'ignore') return { mode, status, rule: index, reason };
  }
  if (context.duplicate_of) {
    if (mode === 'auto') reason += `; looks like ${context.duplicate_of}: confirm`;
    else reason += `; looks like ${context.duplicate_of}`;
    return { mode: 'confirm', status, rule: index, reason, duplicate_of: context.duplicate_of };
  }
  return { mode, status, rule: index, reason };
}

const TRUST_ORDER = ['anyone', 'contributor', 'collaborator', 'owner'] as const;
const rank = (trust: IssueIntakeIssue['trust']) => TRUST_ORDER.indexOf(trust ?? 'anyone');

/**
 * An issue author's trust for one sync pass (task VM-1226): asks the provider's `issueAuthor` at most once per repo
 * and author, and not at all when the issue already says the author is the owner or a collaborator (GitHub's
 * `author_association`) — merged pull requests only matter below that. A provider without the lookup, or one that
 * fails, leaves what the issue reported (unknown = anyone); `failed` says why when asking again may answer (VM-2313).
 * Create one per pass: trust changes between passes.
 * A tracker's author is looked up by account id (`authorId`), never by name; without an id nobody is trusted. An issue
 * another account filed in the author's name (`creatorId`) has the weaker trust of the two.
 */
export function issueAuthorLookup(
  git: Pick<GitProvider, 'issueAuthor'>,
): (
  repo: string,
  issue: Pick<ProviderIssue, 'author' | 'authorId' | 'creatorId' | 'authorTrust'>,
) => Promise<Pick<IssueIntakeIssue, 'trust' | 'merged_prs'> & { failed?: string }> {
  const seen = new Map<string, Promise<IssueAuthorInfo | { failed?: string }>>();
  const one = async (
    repo: string,
    issue: Pick<ProviderIssue, 'author' | 'authorId' | 'authorTrust'>,
  ): Promise<Pick<IssueIntakeIssue, 'trust' | 'merged_prs'> & { failed?: string }> => {
    const reported = issue.authorTrust;
    if (reported === 'owner' || reported === 'collaborator') return { trust: reported };
    const who = issue.authorId === undefined ? issue.author : issue.authorId;
    if (!git.issueAuthor || !who) return { trust: reported ?? null };
    // Logins ignore case, account ids do not.
    const key = `${repo}\n${issue.authorId === undefined ? `login:${who.toLowerCase()}` : `id:${who}`}`;
    let info = seen.get(key);
    if (!info) {
      info = git.issueAuthor(repo, who).catch((err: unknown) => {
        // The provider's answer about this login (a deleted user), not a failure: the next pass gets the same.
        if (err instanceof GitProviderError && (err.code === 'not_found' || err.code === 'invalid')) return {};
        return { failed: err instanceof Error ? err.message : String(err) };
      });
      seen.set(key, info);
    }
    const found = await info;
    if (!('trust' in found)) return { trust: reported ?? null, ...found };
    return { trust: found.trust ?? reported ?? null, merged_prs: found.merged_prs };
  };
  return async (repo, issue) => {
    const author = await one(repo, issue);
    if (issue.creatorId === undefined || issue.creatorId === issue.authorId) return author;
    const creator = await one(repo, { author: '', authorId: issue.creatorId });
    const failed = author.failed ?? creator.failed;
    const weaker = rank(creator.trust) < rank(author.trust) ? creator : author;
    return { ...weaker, ...(failed ? { failed } : {}) };
  };
}
