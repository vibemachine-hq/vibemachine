/**
 * The GitHub App permissions VibeMachine uses (task VM-1420), in one place: the integration test (`vibem integration
 * test`, the integration's page) and the git provider test (`vibem git provider test`) compare an installation's
 * permissions with this table and report each one granted, missing or at a lower level, with the feature it serves.
 */
import type { IntegrationAppEvent, IntegrationKind, IntegrationPermission } from '@vibem/shared';

export type GitHubLevel = 'read' | 'write';

export interface GitHubPermissionNeed {
  /** The permission's key in GitHub's installation answer (`pull_requests`, `repository_hooks`, …). */
  name: string;
  required: GitHubLevel;
  /** What needs it, in plain words. */
  feature: string;
  /** The integration kinds that use it (a git-only integration does not need `issues` for the tracker). */
  kinds: readonly IntegrationKind[];
}

/** Every repository permission VibeMachine uses, with the level it needs. */
export const GITHUB_APP_PERMISSIONS: readonly GitHubPermissionNeed[] = [
  { name: 'metadata', required: 'read', feature: 'repository lookups (GitHub grants it to every App)', kinds: ['git'] },
  { name: 'contents', required: 'write', feature: 'clone, push, merge branches, tags and releases', kinds: ['git'] },
  {
    name: 'pull_requests',
    required: 'write',
    feature: 'open, update and merge pull requests; review comments',
    kinds: ['git'],
  },
  {
    name: 'administration',
    required: 'write',
    feature: 'create and delete repos, repo settings, rulesets, Actions permissions, deploy keys',
    kinds: ['git'],
  },
  {
    name: 'repository_hooks',
    required: 'write',
    feature: 'repo webhooks: pushes, pull requests, issues and CI events without polling',
    kinds: ['git', 'tracker'],
  },
  {
    name: 'issues',
    required: 'write',
    feature: 'issue intake, comments on issues and pull requests, labels',
    kinds: ['git', 'tracker'],
  },
  {
    name: 'checks',
    required: 'read',
    feature: 'check runs of a commit: the CI state before merges and the nightly promote',
    kinds: ['git'],
  },
  {
    name: 'statuses',
    required: 'read',
    feature: 'commit statuses: the CI state before merges and the nightly promote',
    kinds: ['git'],
  },
  {
    name: 'actions',
    required: 'write',
    feature:
      'CI logs and Actions follow-ups (workflow runs and jobs); starting workflows and running them again (vibem ci run, ci rerun)',
    kinds: ['git'],
  },
  {
    name: 'workflows',
    required: 'write',
    feature: 'pushing changes to .github/workflows (CI and release work in runs)',
    kinds: ['git'],
  },
  {
    name: 'actions_variables',
    required: 'write',
    feature: 'Actions variables in the repo settings (vibem repo settings)',
    kinds: ['git'],
  },
  {
    name: 'secrets',
    required: 'write',
    feature: 'Actions secrets filled from the vault in the repo settings (vibem repo settings)',
    kinds: ['git'],
  },
];

/** GitHub's documentation lists the Checks API among what fine-grained tokens cannot use. */
export const NO_CHECKS_API = 'GitHub shows check runs to no fine-grained token';

/**
 * The capabilities of the integration test each agent op of a GitHub integration depends on (VM-3184): a new op gets a
 * row here, so a token that lacks its permission shows in the test and not first as a 403 in a run.
 */
export const GITHUB_OP_CAPABILITIES: Readonly<Record<string, readonly string[]>> = {
  'pr.list': ['pull_requests'],
  'pr.get': ['pull_requests'],
  'pr.comments': ['pull_requests'],
  'pr.comment': ['pull_requests'],
  'issue.list': ['issues.read'],
  'issue.get': ['issues.read'],
  'issue.comments': ['issues.read'],
  'issue.comment': ['comments'],
  'ci.runs': ['ci.read'],
  'ci.run': ['ci.read'],
  'ci.logs': ['ci.read'],
  'ci.jobs': ['ci.read'],
  'ci.artifacts': ['ci.read'],
  'ci.checks': ['check_runs', 'commit_statuses'],
  'ci.dispatch': ['ci.write'],
  'ci.rerun': ['ci.write'],
  'repo.rulesets': ['rulesets.read'],
};

/** The events VibeMachine reacts to (CI failures, pushes, reviews), with what it does on them. */
export const GITHUB_APP_EVENTS: readonly { name: string; feature: string }[] = [
  { name: 'push', feature: 'branch pushes from outside (repo.pushed)' },
  { name: 'pull_request', feature: 'pull request changes: a sync pass' },
  { name: 'issues', feature: 'issue intake without waiting for the poll' },
  { name: 'status', feature: 'CI failures reported as commit statuses' },
  { name: 'workflow_job', feature: 'CI failures of Actions jobs' },
  { name: 'workflow_run', feature: 'CI failures of Actions workflow runs' },
];

const RANK: Readonly<Record<string, number>> = { read: 1, write: 2, admin: 3 };

/** Whether `granted` covers `required` (read < write < admin). */
export function covers(granted: string | null | undefined, required: GitHubLevel): boolean {
  return (RANK[granted ?? ''] ?? 0) >= RANK[required]!;
}

/** The installation's permissions against the table (only the rows of `kinds`; empty = every row). */
export function githubAppPermissions(
  granted: Readonly<Record<string, string>>,
  kinds: readonly IntegrationKind[] = [],
): IntegrationPermission[] {
  return GITHUB_APP_PERMISSIONS.filter((p) => kinds.length === 0 || p.kinds.some((k) => kinds.includes(k))).map(
    (p) => ({
      name: p.name,
      required: p.required,
      granted: granted[p.name] ?? null,
      ok: covers(granted[p.name], p.required),
      feature: p.feature,
    }),
  );
}

/** The App's event subscriptions against the events VibeMachine reacts to. */
export function githubAppEvents(subscribed: readonly string[]): IntegrationAppEvent[] {
  return GITHUB_APP_EVENTS.map((e) => ({ name: e.name, subscribed: subscribed.includes(e.name), feature: e.feature }));
}

/** A personal token's permissions in words: classic scopes from `X-OAuth-Scopes`, or none for a fine-grained token. */
export function tokenPermissionsNote(scopes: readonly string[] | null): string {
  return scopes === null
    ? "fine-grained token: GitHub does not list a fine-grained token's permissions; the integration test asks for the ones VibeMachine uses"
    : `classic token scopes: ${scopes.length ? scopes.join(', ') : 'none'}`;
}

/** `X-OAuth-Scopes` as a list; null when the header is absent (a fine-grained token or an App). */
export function scopesOf(headers: Pick<Headers, 'get'>): string[] | null {
  const raw = headers.get('x-oauth-scopes');
  if (raw === null) return null;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
