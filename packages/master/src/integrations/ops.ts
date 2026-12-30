/**
 * Agent access to integrations (SPEC §17.44.6, task VM-821): agents run named ops (`pr.list`, `issue.comment`, …)
 * through `vibem`, and the master executes them with the integration's credential — no provider token reaches a run.
 *
 * - **Catalog**: the adapter's own ops plus the generic git ops of a git provider (the adapter's `git` facet, or the
 *   legacy git provider a migrated git integration mirrors, VM-819).
 * - **Scope**: a project-confined caller (run, project controller) reaches only integrations its project may use —
 *   enabled, allowed for the project, and named by one of its roles (or its current git provider until the roles are
 *   read by the git code). Repo ops take the project's repo name, never a provider path: the master resolves it to the
 *   repo's name at the provider and refuses a repo hosted elsewhere. Tracker ops likewise get the scope of the
 *   project's repo (VM-2272).
 * - **Rights**: `integrations.ops_read` / `integrations.ops_write` of the caller's role (`permissions.<role>`, VM-803).
 * - **Audit**: every call, refused ones included, publishes `integration.called {integration, op, target, status, ms}`
 *   (never args or bodies); runs are rate-limited per minute.
 * - **Untrusted**: results carry text from outside (issue bodies, comments): marked `untrusted` (VM-844), redacted.
 *   An op with a `trust` verdict judges its answer instead (VM-1538: CI output of the project's own workflows on
 *   protected refs is trusted, a fork pull request's is not); the audit event carries the verdict's reason.
 */
import {
  INTEGRATION_ROLE_NAMES,
  PULL_LIST_MAX,
  type CiArtifactInfo,
  type CiRunInfo,
  type GitProvider,
  type IntegrationRole,
  type IntegrationConfig,
  type IntegrationOp,
  type IntegrationOpArg,
  type IntegrationOpDef,
  type IntegrationOpResult,
  type IntegrationOpTarget,
  type JsonObject,
  type Repo,
} from '@vibem/shared';
import type { PermissionService } from '../auth/permissions.js';
import { AskRequired, permissionDenied } from '../auth/permissions.js';
import { askApproved } from '../auth/ask-context.js';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { IntegrationRow } from '../db/repositories/integrations.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { CI_TAIL_DEFAULT, CI_TAIL_MAX, readCiLogs } from '../git/ci-logs.js';
import { ciResultTrust, protectedRefs, type CiTrust } from '../git/ci-trust.js';
import { normalizeRemote, providerRepoName } from '../git/protect.js';
import { remoteName } from '../git/provider-sync.js';
import { gitHostName } from './legacy-bridge.js';
import type { IntegrationService } from './service.js';
import { trackerRepo, unconfirmedName } from './tracker-scope.js';

/** Default calls per run and minute (ops and MCP tool calls together). */
export const OPS_PER_MINUTE = 60;
/** Largest result an op may answer (JSON), so one call cannot flood a run's context. */
const RESULT_MAX = 512 * 1024;
const ERROR_MAX = 500;

/** Largest CI artifact (zip) the master passes on (VM-3094). */
export const CI_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export const OPS_READ = 'integrations.ops_read';
export const OPS_WRITE = 'integrations.ops_write';

export interface IntegrationOpsDeps {
  integrations: IntegrationService;
  repos: Pick<Repositories, 'projects' | 'repos'>;
  permissions?: PermissionService;
  events?: EventBus;
  /** The legacy git provider a migrated git integration mirrors (key = git provider name, VM-819). */
  legacyGit?: (name: string) => GitProvider | undefined;
  /** The record name of the project's current git provider, not its kind (its repo host until the git code reads `integrations.roles`). */
  projectGitName?: (projectId: string) => string | undefined;
  ratePerMinute?: () => number;
  now?: () => number;
}

/** Who calls: the request's grant. */
export interface OpsCaller {
  grant: Grant;
}

const repoArg: IntegrationOpArg = {
  name: 'repo',
  type: 'string',
  required: false,
  description: "the project's repo (default: its only repo on this integration, else its workspace repo)",
};
const numberArg = (what: string): IntegrationOpArg => ({
  name: 'number',
  type: 'integer',
  required: true,
  description: `${what} number`,
});

/** Most issues `issue.list` answers with a `limit`. */
const ISSUE_LIST_MAX = 100;

function pageArg(args: Readonly<Record<string, unknown>>): number {
  if (typeof args.page !== 'number') return 1;
  if (args.page < 1) throw HttpError.badRequest('arg page starts at 1', { field: 'args.page' });
  return args.page;
}

function stateArg(args: Readonly<Record<string, unknown>>, unset: 'open' | 'all'): 'open' | 'closed' | 'all' {
  const state = args.state ?? unset;
  if (state !== 'open' && state !== 'closed' && state !== 'all') {
    throw HttpError.badRequest('arg state must be open, closed or all', { field: 'args.state' });
  }
  return state;
}

/** Where a `target: repo` op acted, for its trust verdict: the repo's name at the provider and its record. */
export interface OpTrustContext {
  repo: string;
  record: Pick<Repo, 'default_branch' | 'merge_to'> | undefined;
}

/**
 * An op as the master runs it: `trust` (VM-1538) judges one answer — trusted or not, and why — instead of the op's
 * fixed `untrusted` flag.
 */
export type OpDef = IntegrationOpDef & { trust?: (result: unknown, ctx: OpTrustContext) => CiTrust };

/** A generic git op and whether a provider implements it. */
export type GitOpDef = OpDef & { has: (g: GitProvider) => boolean };

/** CI answers (`ci.runs`, `ci.run`, `ci.logs`, `ci.jobs`, `ci.artifacts`): trusted for the project's own workflows on protected refs. */
const ciTrust = (result: unknown, ctx: OpTrustContext) => ciResultTrust(result, protectedRefs(ctx.record));

const CI_ARTIFACTS = 'ci.artifacts';

/** What `ci.artifacts` answers. */
interface CiArtifacts {
  run: CiRunInfo | null;
  artifacts: CiArtifactInfo[];
}

/** The zip of a CI artifact on its way through the master (VM-3094). */
export interface CiArtifactDownload {
  artifact: CiArtifactInfo;
  data: AsyncIterable<Uint8Array>;
}

/** The generic git ops over a {@link GitProvider} (whatever of them the provider implements). */
export function gitOps(git: (cfg: IntegrationConfig) => GitProvider): GitOpDef[] {
  const num = (args: Readonly<Record<string, unknown>>) => args.number as number;
  const repo = (t: IntegrationOpTarget) => t.repo!;
  return [
    {
      name: 'pr.list',
      kind: 'git',
      summary: 'Pull requests of a repo, newest first',
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'state', type: 'string', required: false, description: 'open (default), closed (incl. merged) or all' },
        {
          name: 'limit',
          type: 'integer',
          required: false,
          description: `at most this many (default 30, max ${PULL_LIST_MAX})`,
        },
        { name: 'page', type: 'integer', required: false, description: 'older ones, limit per page (default 1)' },
      ],
      has: (g) => !!g.listPullRequests,
      run: (cfg, args, t) => {
        const page = pageArg(args);
        return git(cfg).listPullRequests!(repo(t), {
          state: stateArg(args, 'open'),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(page > 1 ? { page } : {}),
        });
      },
    },
    {
      name: 'pr.get',
      kind: 'git',
      summary: 'One pull request: title, state, branches, merge state',
      write: false,
      target: 'repo',
      args: [repoArg, numberArg('pull request')],
      has: (g) => !!g.getPullRequest,
      run: async (cfg, args, t) => (await git(cfg).getPullRequest!(repo(t), num(args))) ?? null,
    },
    {
      name: 'pr.comments',
      kind: 'git',
      summary: 'Comments of a pull request',
      write: false,
      target: 'repo',
      args: [repoArg, numberArg('pull request')],
      has: (g) => !!g.listComments,
      run: (cfg, args, t) => git(cfg).listComments!(repo(t), num(args), { pullRequest: true }),
    },
    {
      name: 'issue.list',
      kind: 'git',
      summary: 'Issues of a repo (newest activity first)',
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'since', type: 'string', required: false, description: 'ISO time: changed since' },
        { name: 'state', type: 'string', required: false, description: 'open, closed or all (default)' },
        {
          name: 'limit',
          type: 'integer',
          required: false,
          description: `at most this many (max ${ISSUE_LIST_MAX}; default: all)`,
        },
        {
          name: 'page',
          type: 'integer',
          required: false,
          description: 'with limit: less recently changed ones, limit per page (default 1)',
        },
      ],
      has: (g) => !!g.listIssues,
      run: async (cfg, args, t) => {
        const page = pageArg(args);
        const state = stateArg(args, 'all');
        const limit =
          typeof args.limit === 'number' ? Math.min(ISSUE_LIST_MAX, Math.max(1, Math.floor(args.limit))) : null;
        const issues = await git(cfg).listIssues!(repo(t), {
          ...(typeof args.since === 'string' ? { since: args.since } : {}),
          ...(state !== 'all' ? { state } : {}),
          ...(limit ? { max: page * limit } : {}),
        });
        return limit ? issues.slice((page - 1) * limit, page * limit) : issues;
      },
    },
    {
      name: 'issue.get',
      kind: 'git',
      summary: 'One issue: title, state, labels, body',
      write: false,
      target: 'repo',
      args: [repoArg, numberArg('issue')],
      has: (g) => !!g.getIssue,
      run: async (cfg, args, t) => (await git(cfg).getIssue!(repo(t), num(args))) ?? null,
    },
    {
      name: 'issue.comments',
      kind: 'git',
      summary: 'Comments of an issue',
      write: false,
      target: 'repo',
      args: [repoArg, numberArg('issue')],
      has: (g) => !!g.listComments,
      run: (cfg, args, t) => git(cfg).listComments!(repo(t), num(args)),
    },
    {
      name: 'ci.runs',
      kind: 'git',
      trust: ciTrust,
      summary: 'CI workflow runs of a repo in any state, newest first (GitHub Actions)',
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'workflow', type: 'string', required: false, description: 'only this workflow (file name or id)' },
        { name: 'branch', type: 'string', required: false, description: 'only runs on this branch' },
        { name: 'limit', type: 'integer', required: false, description: 'at most this many (default 20, max 100)' },
        { name: 'page', type: 'integer', required: false, description: 'older runs, limit per page (default 1)' },
      ],
      has: (g) => !!g.ciRuns,
      run: (cfg, args, t) => {
        pageArg(args);
        return git(cfg).ciRuns!(repo(t), {
          ...(typeof args.workflow === 'string' ? { workflow: args.workflow } : {}),
          ...(typeof args.branch === 'string' ? { branch: args.branch } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(typeof args.page === 'number' ? { page: args.page } : {}),
        });
      },
    },
    {
      name: 'ci.run',
      kind: 'git',
      trust: ciTrust,
      summary: 'One CI workflow run: status, conclusion, duration, failed jobs',
      write: false,
      target: 'repo',
      args: [repoArg, { name: 'id', type: 'string', required: true, description: "the host's run id" }],
      has: (g) => !!g.ciRun,
      run: async (cfg, args, t) => (await git(cfg).ciRun!(repo(t), String(args.id))) ?? null,
    },
    {
      name: 'ci.logs',
      kind: 'git',
      trust: ciTrust,
      summary:
        "A CI run's job logs: the last lines and the highlights (failed tests, summaries, errors) of its failed jobs " +
        '(or the named one)',
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'id', type: 'string', required: false, description: 'run id (default: the newest completed run)' },
        { name: 'workflow', type: 'string', required: false, description: 'newest run of this workflow' },
        { name: 'branch', type: 'string', required: false, description: 'newest run on this branch' },
        { name: 'sha', type: 'string', required: false, description: 'newest run of this commit' },
        {
          name: 'job',
          type: 'string',
          required: false,
          description: 'the job with this id, else jobs whose name contains this (default: failed)',
        },
        {
          name: 'tail',
          type: 'integer',
          required: false,
          description: `lines per job (default ${CI_TAIL_DEFAULT}, max ${CI_TAIL_MAX})`,
        },
        {
          name: 'first_error',
          type: 'boolean',
          required: false,
          description: 'when the last lines do not hold the first error, give the lines around it instead',
        },
      ],
      has: (g) => !!(g.ciRun && g.ciRuns && g.ciJobs && g.ciJobLog),
      run: (cfg, args, t) => {
        const g = git(cfg) as Required<Pick<GitProvider, 'ciRun' | 'ciRuns' | 'ciJobs' | 'ciJobLog'>>;
        const str = (k: string) =>
          typeof args[k] === 'string' && String(args[k]).trim() ? String(args[k]).trim() : undefined;
        const opts: Parameters<typeof readCiLogs>[2] = {};
        for (const k of ['id', 'workflow', 'branch', 'sha', 'job'] as const) {
          const v = str(k);
          if (v) opts[k] = v;
        }
        if (typeof args.tail === 'number') opts.tail = args.tail;
        if (args.first_error === true) opts.firstError = true;
        return readCiLogs(g, repo(t), opts);
      },
    },
    {
      name: 'ci.jobs',
      kind: 'git',
      trust: ciTrust,
      summary: "A CI workflow run with its jobs (latest attempt): each job's state, conclusion and first failed step",
      write: false,
      target: 'repo',
      args: [repoArg, { name: 'id', type: 'string', required: true, description: "the host's run id" }],
      has: (g) => !!(g.ciRun && g.ciJobs),
      run: async (cfg, args, t) => {
        const g = git(cfg);
        const run = (await g.ciRun!(repo(t), String(args.id))) ?? null;
        return { run, jobs: run ? await g.ciJobs!(repo(t), run.id) : [] };
      },
    },
    {
      name: CI_ARTIFACTS,
      kind: 'git',
      trust: ciTrust,
      summary: "A CI workflow run with the artifacts it kept: each one's name, zip size and expiry (GitHub Actions)",
      write: false,
      target: 'repo',
      args: [repoArg, { name: 'id', type: 'string', required: true, description: "the host's run id" }],
      has: (g) => !!(g.ciRun && g.ciArtifacts && g.ciArtifactZip),
      run: async (cfg, args, t): Promise<CiArtifacts> => {
        const g = git(cfg);
        const run = (await g.ciRun!(repo(t), String(args.id))) ?? null;
        return { run, artifacts: run ? await g.ciArtifacts!(repo(t), run.id) : [] };
      },
    },
    {
      name: 'ci.checks',
      kind: 'git',
      trust: (result, ctx) => checksTrust(result, protectedRefs(ctx.record)),
      summary: 'The CI checks (check runs and commit statuses) of the commit a branch, tag or sha names',
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'ref', type: 'string', required: true, description: 'branch, tag or commit sha' },
        {
          name: 'history',
          type: 'boolean',
          required: false,
          description: 'every run of each check, not only the newest',
        },
      ],
      has: (g) => !!g.commitChecks,
      run: async (cfg, args, t) => {
        const ref = String(args.ref).trim();
        if (!ref) throw HttpError.badRequest('arg ref is empty', { field: 'args.ref' });
        const res = await git(cfg).commitChecks!(repo(t), ref, { history: args.history === true });
        return res ? { ref, ...res } : null;
      },
    },
    {
      name: 'repo.rulesets',
      kind: 'git',
      untrusted: false,
      summary: "The repo's rulesets with their rules (GitHub; the organisation's that apply included)",
      write: false,
      target: 'repo',
      args: [
        repoArg,
        { name: 'branch', type: 'string', required: false, description: 'only rulesets that apply to this branch' },
      ],
      has: (g) => !!g.rulesets,
      run: (cfg, args, t) =>
        git(cfg).rulesets!(
          repo(t),
          typeof args.branch === 'string' && args.branch.trim() ? { branch: args.branch.trim() } : {},
        ),
    },
    {
      name: 'ci.dispatch',
      kind: 'git',
      summary: 'Start a workflow that has a manual trigger (workflow_dispatch) on a branch or tag',
      write: true,
      target: 'repo',
      args: [
        repoArg,
        { name: 'workflow', type: 'string', required: true, description: 'workflow file name (nightly.yml) or id' },
        { name: 'ref', type: 'string', required: false, description: "branch or tag (default: the repo's default)" },
        {
          name: 'inputs',
          type: 'string',
          required: false,
          description: 'the workflow inputs as a JSON object of scalars, e.g. {"force":true}',
        },
      ],
      has: (g) => !!g.dispatchWorkflow,
      run: async (cfg, args, t) => {
        const g = git(cfg);
        const inputs = workflowInputs(args.inputs);
        let ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : '';
        if (!ref) {
          ref = (await g.getRepo(repo(t)))?.defaultBranch ?? '';
          if (!ref) throw HttpError.badRequest('give the ref: the repo has no default branch', { field: 'args.ref' });
        }
        return g.dispatchWorkflow!(repo(t), {
          workflow: String(args.workflow),
          ref,
          ...(inputs ? { inputs } : {}),
        });
      },
    },
    {
      name: 'ci.rerun',
      kind: 'git',
      summary: 'Run a completed CI workflow run again: all its jobs, or only the failed ones',
      write: true,
      target: 'repo',
      args: [
        repoArg,
        { name: 'id', type: 'string', required: true, description: "the host's run id" },
        {
          name: 'failed',
          type: 'boolean',
          required: false,
          description: 'only the failed jobs and those that depend on them',
        },
      ],
      has: (g) => !!g.rerunWorkflow,
      run: async (cfg, args, t) => ({
        run: await git(cfg).rerunWorkflow!(repo(t), String(args.id), { failed: args.failed === true }),
      }),
    },
    {
      name: 'pr.comment',
      kind: 'git',
      summary: 'Comment on a pull request',
      write: true,
      target: 'repo',
      args: [
        repoArg,
        numberArg('pull request'),
        { name: 'body', type: 'string', required: true, description: 'markdown' },
      ],
      has: (g) => !!g.commentPullRequest,
      run: async (cfg, args, t) => {
        await git(cfg).commentPullRequest!(repo(t), num(args), String(args.body));
        return { ok: true };
      },
    },
    {
      name: 'issue.comment',
      kind: 'git',
      summary: 'Comment on an issue',
      write: true,
      target: 'repo',
      args: [repoArg, numberArg('issue'), { name: 'body', type: 'string', required: true, description: 'markdown' }],
      has: (g) => !!g.commentIssue,
      run: async (cfg, args, t) => {
        await git(cfg).commentIssue!(repo(t), num(args), String(args.body));
        return { ok: true };
      },
    },
  ];
}

/**
 * The verdict on a `ci.checks` answer (VM-1769): check names and descriptions of a protected branch's or release tag's
 * commit come from the project's own CI; any other ref's (a pull request branch) may carry outside text.
 */
export function checksTrust(result: unknown, refs: readonly string[]): CiTrust {
  if (result === null) return { trusted: true, reason: 'no such ref' };
  const ref = (result as { ref?: unknown } | null)?.ref;
  if (typeof ref !== 'string') return { trusted: false, reason: 'CI checks of an unknown ref' };
  if (refs.includes(ref) || /^v\d+(\.\d+)*([-+][0-9A-Za-z.-]+)?$/.test(ref)) {
    return { trusted: true, reason: `CI checks of ${ref}` };
  }
  return { trusted: false, reason: `CI checks of ${ref} (not a protected branch or release tag)` };
}

/** The `inputs` arg of `ci.dispatch`: a JSON object of scalars, as the strings GitHub takes (VM-1470). */
export function workflowInputs(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw HttpError.badRequest('arg inputs must be a JSON object, e.g. {"force":true}', { field: 'args.inputs' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw HttpError.badRequest('arg inputs must be a JSON object, e.g. {"force":true}', { field: 'args.inputs' });
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
      throw HttpError.badRequest(`input ${k} must be a string, number or boolean`, { field: 'args.inputs' });
    }
    out[k] = String(v);
  }
  return out;
}

export class IntegrationOpsService {
  /** Call times per run (ms), for the per-run rate limit. */
  private readonly calls = new Map<string, number[]>();

  constructor(private readonly deps: IntegrationOpsDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ── scope ──────────────────────────────────────────────────────────────────

  /** The project a call is for: a confined caller's own; the owner and the global controller name one (optional). */
  projectOf(caller: OpsCaller, requested?: string): string | null {
    const g = caller.grant;
    const own = g.kind === 'run' ? g.project : g.kind === 'controller' ? g.project : null;
    if (own) {
      if (requested) {
        const p = this.deps.repos.projects.resolve(requested);
        if (!p || p.id !== own) throw new HttpError(403, 'forbidden', 'this token is confined to another project');
      }
      return own;
    }
    if (g.kind !== 'owner' && g.kind !== 'controller') {
      throw new HttpError(403, 'forbidden', `integration ops are not available to ${g.kind} tokens`);
    }
    if (!requested) return null;
    const p = this.deps.repos.projects.resolve(requested);
    if (!p) throw HttpError.badRequest(`project ${requested} not found`, { field: 'project' });
    return p.id;
  }

  private confined(caller: OpsCaller): boolean {
    const g = caller.grant;
    return g.kind === 'run' || (g.kind === 'controller' && g.project !== null);
  }

  /**
   * Whether `projectId` may use the integration (§17.44.6): enabled, allowed for it, and named by one of its roles —
   * an AI integration (no role, VM-1757) — or its current git provider (a migrated git integration) until the git code
   * reads the roles.
   */
  usable(row: IntegrationRow, projectId: string): boolean {
    if (!row.enabled) return false;
    if (row.allowed_projects.length > 0 && !row.allowed_projects.includes(projectId)) return false;
    // AI integrations have no role (VM-1757): every enabled one allowed for the project serves its runs.
    if (row.kinds.includes('ai')) return true;
    const roles = this.deps.integrations.roles(projectId).roles;
    if (roles.some((r) => r.effective.some((e) => e.id === row.id))) return true;
    const git = this.deps.projectGitName?.(projectId);
    if (!!git && row.migrated_table === 'git_providers' && row.migrated_key === git) return true;
    // It hosts one of the project's repos (VM-3117).
    const host = gitHostName(row);
    return !!host && this.deps.repos.repos.list(projectId).some((r) => r.host === host);
  }

  /**
   * A role name as `:ref` (task VM-1056: runs cannot read the project's roles): the first usable integration the
   * project's role resolves to. `repo_host` falls back to the project's current git provider (its repo host until the
   * git code reads the roles), `issue_sources` to the repo host (issues come from the repos' git provider until the
   * tracker adapters, §17.13). Not a role name → undefined.
   */
  roleRow(ref: string, projectId: string | null): IntegrationRow | undefined {
    if (!(INTEGRATION_ROLE_NAMES as string[]).includes(ref)) return undefined;
    const role = ref as IntegrationRole;
    if (!projectId) {
      throw HttpError.badRequest(`the role ${role} names a project's integration: give the project`, {
        field: 'project',
      });
    }
    const roles = this.deps.integrations.roles(projectId).roles;
    const chain: IntegrationRole[] = role === 'issue_sources' ? ['issue_sources', 'repo_host'] : [role];
    for (const r of chain) {
      for (const e of roles.find((x) => x.role === r)?.effective ?? []) {
        const row = safe(() => this.deps.integrations.rowOf(e.id, { projectId }));
        if (row && this.usable(row, projectId)) return row;
      }
      if (r === 'repo_host') {
        const git = this.deps.projectGitName?.(projectId);
        const row = git
          ? this.deps.integrations.rows().find((x) => x.migrated_table === 'git_providers' && x.migrated_key === git)
          : undefined;
        if (row && this.usable(row, projectId)) return row;
      }
    }
    throw new HttpError(404, 'not_found', `the project's role ${role} names no integration this caller may use`, {
      reason: 'no_role_integration',
      hint: `the owner sets it with vibem integration use <name> --role ${role}`,
    });
  }

  /**
   * The integration for a caller (by id, name or project role): a confined caller sees only those its project may
   * use (else 404).
   */
  private rowFor(ref: string, caller: OpsCaller, projectId: string | null): IntegrationRow {
    const row = this.roleRow(ref, projectId) ?? this.deps.integrations.rowOf(ref, projectId ? { projectId } : {});
    if (this.confined(caller) && projectId && !this.usable(row, projectId)) {
      throw new HttpError(404, 'not_found', `integration ${ref} not found`, {
        reason: 'not_usable',
        hint: 'runs reach only enabled integrations allowed for their project and named by one of its roles',
      });
    }
    return row;
  }

  // ── catalog ────────────────────────────────────────────────────────────────

  /** The legacy git provider a migrated git integration mirrors. */
  private legacyGit(row: IntegrationRow): GitProvider | undefined {
    if (row.migrated_table !== 'git_providers' || !row.migrated_key) return undefined;
    return this.deps.legacyGit?.(row.migrated_key);
  }

  /** Every op of an integration with how to run it. */
  private catalog(row: IntegrationRow): OpDef[] {
    const adapter = this.deps.integrations.adapter(row.provider);
    const out = new Map<string, OpDef>();
    for (const op of adapter?.ops ?? []) if (row.kinds.includes(op.kind)) out.set(op.name, op);
    if (row.kinds.includes('git')) {
      const facet = adapter?.facets?.git;
      const legacy = this.legacyGit(row);
      const source = facet ?? (legacy ? () => legacy : undefined);
      if (source) {
        // Probe what the provider implements without credentials: the facet with an empty config, else the legacy one.
        const probe = legacy ?? (facet ? safe(() => facet(this.blankConfig(row))) : undefined);
        for (const op of gitOps(source)) {
          if (!out.has(op.name) && probe && op.has(probe)) out.set(op.name, op);
        }
      }
    }
    return [...out.values()];
  }

  private blankConfig(row: IntegrationRow): IntegrationConfig {
    return {
      id: row.id,
      name: row.name,
      provider: row.provider,
      kinds: row.kinds,
      url: row.url,
      settings: row.settings,
      auth: { method: row.auth.method, username: row.auth.username, secret: null, extra: {} },
    };
  }

  /** `integrations.ops_read|ops_write` for the caller: true/false; an unapproved `ask` throws. Owner: true. */
  private allowed(caller: OpsCaller, write: boolean, projectId: string | null, opts: { throws: boolean }): boolean {
    const p = this.deps.permissions;
    const subject = p?.subjectOf(caller.grant) ?? null;
    if (!p || !subject) return caller.grant.kind === 'owner' || !p;
    const entry = p.resolve(subject, write ? OPS_WRITE : OPS_READ, projectId);
    if (entry.value === 'allow') return true;
    if (!opts.throws) return false;
    if (entry.value === 'ask') {
      if (askApproved()) return true;
      throw new AskRequired(entry);
    }
    throw permissionDenied(entry);
  }

  /** Whether the caller's permissions allow read (or write) ops now; never throws (an `ask` counts as no). */
  may(caller: OpsCaller, write: boolean, projectId: string | null): boolean {
    return this.allowed(caller, write, projectId, { throws: false });
  }

  /** `GET /integrations/:ref/ops`. */
  list(ref: string, caller: OpsCaller, project?: string): IntegrationOp[] {
    const projectId = this.projectOf(caller, project);
    const row = this.rowFor(ref, caller, projectId);
    return this.catalog(row).map((op) => ({
      name: op.name,
      kind: op.kind,
      summary: op.summary,
      write: op.write,
      target: op.target,
      args: op.args.map((a) => ({ ...a })),
      allowed: this.allowed(caller, op.write, projectId, { throws: false }),
    }));
  }

  // ── calls ──────────────────────────────────────────────────────────────────

  /** Counts one call of a run against `ratePerMinute`; 429 past it. */
  rateCheck(caller: OpsCaller): void {
    if (caller.grant.kind !== 'run') return;
    const limit = this.deps.ratePerMinute?.() ?? OPS_PER_MINUTE;
    if (limit <= 0) return;
    const now = this.now();
    const recent = (this.calls.get(caller.grant.run) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= limit) {
      this.calls.set(caller.grant.run, recent);
      throw new HttpError(429, 'rate_limited', `at most ${limit} integration calls per minute for a run`, {
        retry_after_s: Math.ceil((60_000 - (now - recent[0]!)) / 1000),
      });
    }
    recent.push(now);
    this.calls.set(caller.grant.run, recent);
  }

  /** Publishes `integration.called` (no args, no bodies). */
  audit(
    caller: OpsCaller,
    actor: string,
    entry: {
      integration: string;
      integration_id: string | null;
      op: string;
      target: string | null;
      /** The result carries text from outside (VM-844); a run that read it has its merge held (VM-856). */
      untrusted?: boolean;
      /** Why the result was (not) trusted, when the op judged it (VM-1538). */
      trust_reason?: string | null;
    },
    projectId: string | null,
    status: string,
    ms: number,
  ): void {
    const data: JsonObject = {
      integration: entry.integration,
      integration_id: entry.integration_id,
      op: entry.op,
      target: entry.target,
      status,
      ms,
      untrusted: entry.untrusted ?? false,
      ...(entry.trust_reason ? { trust_reason: entry.trust_reason } : {}),
      run_id: caller.grant.kind === 'run' ? caller.grant.run : null,
    };
    this.deps.events?.publish({
      type: 'integration.called',
      actor,
      project_id: projectId,
      summary: `integration ${entry.integration} ${entry.op}${entry.target ? ` on ${entry.target}` : ''}: ${status}`,
      data,
      ...(caller.grant.kind === 'run' ? { run_id: caller.grant.run } : {}),
    });
  }

  /** Validated args: known names, required ones present, types coerced (the CLI sends strings). */
  private args(op: IntegrationOpDef, raw: Readonly<Record<string, string | number | boolean>>) {
    const out: Record<string, string | number | boolean> = {};
    const known = new Map(op.args.map((a) => [a.name, a]));
    const unknown = Object.keys(raw).filter((k) => !known.has(k));
    if (unknown.length) {
      throw HttpError.badRequest(
        `unknown arg ${unknown.join(', ')} for ${op.name} (takes ${[...known.keys()].join(', ')})`,
        {
          field: 'args',
        },
      );
    }
    for (const a of op.args) {
      const v = raw[a.name];
      if (v === undefined || v === '') {
        if (a.required) throw HttpError.badRequest(`${op.name} needs arg ${a.name}`, { field: `args.${a.name}` });
        continue;
      }
      if (a.type === 'integer') {
        const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : NaN;
        if (!Number.isSafeInteger(n)) throw HttpError.badRequest(`arg ${a.name} must be an integer`);
        out[a.name] = n;
      } else if (a.type === 'boolean') {
        if (typeof v === 'boolean') out[a.name] = v;
        else if (v === 'true' || v === 'false') out[a.name] = v === 'true';
        else throw HttpError.badRequest(`arg ${a.name} must be true or false`);
      } else {
        out[a.name] = String(v);
      }
    }
    return out;
  }

  /** The integration's git provider with its credential on the master; undefined when it has none. */
  private async gitOf(row: IntegrationRow): Promise<{ git: GitProvider; cfg?: IntegrationConfig } | undefined> {
    const legacy = this.legacyGit(row);
    if (legacy) return { git: legacy };
    const facet = this.deps.integrations.adapter(row.provider)?.facets?.git;
    if (!facet) return undefined;
    await this.deps.integrations.prepare(row);
    const cfg = this.deps.integrations.adapterConfig(row);
    return { git: facet(cfg), cfg };
  }

  /**
   * The name at the provider of a project's repo that calls on the integration may act on, else null (VM-2270). Two
   * things must hold. The owner stands behind the remote: `provider_access` on the git provider that hosts it,
   * `remote_trusted` on any other integration. And the integration hosts exactly this remote: host, owner and name, not
   * just the last path segment, which the provider would look up under its own owner. `provider_access` says both; for
   * another integration its provider is asked. A provider that cannot answer throws (502).
   */
  async hostedName(row: IntegrationRow, projectId: string, repo: Repo): Promise<string | null> {
    const name = remoteName(repo);
    if (!name) return null;
    const host = gitHostName(row);
    if (repo.host ? repo.host === host : hostsProject(row, this.deps.projectGitName?.(projectId))) {
      return repo.provider_access ? name : null;
    }
    if (!repo.remote_trusted) return null;
    let cfg: IntegrationConfig | undefined;
    try {
      const found = await this.gitOf(row);
      cfg = found?.cfg;
      if (found?.git.capabilities.repos) return await providerRepoName(found.git, repo.remote);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(502, 'unavailable', this.deps.integrations.scrubFor(msg, cfg, ERROR_MAX), {
        reason: 'integration_failed',
      });
    }
    // An adapter without a git provider to ask: the remote must be below the integration's address (and its owner).
    const base = row.url ? normalizeRemote(row.url) : null;
    const remote = normalizeRemote(repo.remote);
    if (!base || !remote || base.host !== remote.host || base.port !== remote.port) return null;
    const owner = typeof row.settings.owner === 'string' ? row.settings.owner.toLowerCase() : null;
    const prefix = base.path ? `${base.path}/` : '';
    if (!remote.path.startsWith(prefix)) return null;
    const parent = remote.path.slice(prefix.length).split('/').slice(0, -1).join('/');
    return !owner || parent === owner ? name : null;
  }

  /** The project's repo an arg names (by name or id); undefined without one, 400 when the project has no such repo. */
  private projectRepo(projectId: string, arg: unknown): Repo | undefined {
    if (arg === undefined) return undefined;
    const ref = String(arg);
    const repo = this.deps.repos.repos.list(projectId).find((r) => r.name === ref || r.id === ref);
    if (!repo) {
      throw HttpError.badRequest(`repo ${ref} is not a repo of the project`, { reason: 'not_project_resource' });
    }
    return repo;
  }

  /**
   * Where a tracker op acts (VM-2272): the scope of the project's repo. Without `repo` the project's synced repos
   * decide, else all but its reference repos, where one the integration maps goes before its default scope; several
   * scopes → 400 naming the repos. Only a caller outside any project (the owner) names an entry of the map itself.
   */
  private trackerTarget(
    row: IntegrationRow,
    cfg: IntegrationConfig,
    op: IntegrationOpDef,
    args: Record<string, unknown>,
    projectId: string | null,
  ): { target: IntegrationOpTarget; label: string | null } {
    const tracker = this.deps.integrations.adapter(row.provider)?.facets?.tracker?.(cfg);
    if (!tracker) return { target: {}, label: null };
    const answer = (scope: string | null, label: string | null) => ({ target: scope ? { scope } : {}, label });
    if (!projectId) {
      const name = typeof args.repo === 'string' ? args.repo : '';
      return answer(tracker.scope({ name, remote: '', project: '', name_trusted: true }).scope, name || null);
    }
    const project = this.deps.repos.projects.get(projectId);
    const lookup = (repo: Repo) => ({ repo, ...tracker.scope(trackerRepo(project, repo)) });
    const refuse = (repo: Repo): never => {
      const { message, hint } = unconfirmedName(trackerRepo(project, repo), row.name);
      throw HttpError.badRequest(message, { reason: 'not_project_resource', hint });
    };
    const named = this.projectRepo(projectId, args.repo);
    if (named) {
      const at = lookup(named);
      return at.unconfirmed ? refuse(named) : answer(at.scope, named.name);
    }
    const own = this.deps.repos.repos.list(projectId).filter((r) => r.role !== 'reference');
    const synced = own.filter((r) => r.issue_sync);
    const all = (synced.length ? synced : own).map(lookup);
    const usable = all.filter((r) => r.scope !== null);
    const mapped = usable.filter((r) => r.mapped);
    const found = synced.length || !mapped.length ? usable : mapped;
    if (new Set(found.map((r) => r.scope)).size > 1) {
      throw HttpError.badRequest(`${op.name} needs arg repo: one of ${found.map((r) => r.repo.name).join(', ')}`, {
        field: 'args.repo',
      });
    }
    // An unconfirmed entry must not fall back to the default scope: the same numbers are other issues there.
    const open = all.find((r) => r.unconfirmed);
    if (open && !found.some((r) => r.mapped)) return refuse(open.repo);
    if (found[0]) return answer(found[0].scope, found[0].repo.name);
    // No repo to ask for: the integration's default scope.
    return answer(
      all.length ? null : tracker.scope({ name: '', remote: '', project: '', name_trusted: false }).scope,
      null,
    );
  }

  /** `target: repo`: the project's repo (by name or id) hosted on this integration → its name at the provider. */
  private async target(
    row: IntegrationRow,
    op: IntegrationOpDef,
    args: Record<string, unknown>,
    projectId: string | null,
  ) {
    if (op.target !== 'repo') return { target: {}, label: null, record: undefined };
    if (!projectId) {
      throw HttpError.badRequest(`${op.name} acts on a project's repo: give the project`, { field: 'project' });
    }
    const repos = this.deps.repos.repos.list(projectId);
    if (args.repo === undefined) {
      // VM-1056: without a repo, the project's only non-reference repo on this integration, else its workspace repo.
      const here: { repo: Repo; name: string }[] = [];
      for (const repo of repos.filter((r) => r.role !== 'reference')) {
        const name = await this.hostedName(row, projectId, repo);
        if (name) here.push({ repo, name });
      }
      const found = here.length === 1 ? here[0] : here.find((r) => r.repo.role === 'workspace');
      if (!found) {
        throw HttpError.badRequest(
          here.length
            ? `${op.name} needs arg repo: one of ${here.map((r) => r.repo.name).join(', ')}`
            : `the project has no repo on integration ${row.name}`,
          { field: 'args.repo' },
        );
      }
      return { target: { repo: found.name }, label: found.repo.name, record: found.repo };
    }
    const repo = this.projectRepo(projectId, args.repo)!;
    const name = await this.hostedName(row, projectId, repo);
    if (!name) {
      const confirm = !repo.remote_trusted && remoteName(repo);
      throw HttpError.badRequest(
        confirm
          ? `the remote of repo ${repo.name} was not set by the owner: integration ${row.name} does not act on it`
          : `repo ${repo.name} is not hosted on integration ${row.name}`,
        {
          reason: 'not_project_resource',
          ...(confirm
            ? {
                hint: `the owner sets it with vibem repo set ${repo.name} --project ${this.deps.repos.projects.get(projectId)?.slug ?? projectId} --remote ${repo.remote}`,
              }
            : {}),
        },
      );
    }
    delete args.repo;
    return { target: { repo: name }, label: repo.name, record: repo };
  }

  /**
   * What a pipeline `git` step acts on (task VM-1359): the integration (`ref`, a name or role; default the project's
   * `repo_host`), usable by the project (enabled, allowed, named by a role or its git provider), the project's repo on
   * it (by name; default its only code repo there, else its workspace repo) and the provider with the integration's
   * credentials, which never leave the master. `scrub` removes those credentials from a message.
   */
  async gitTarget(
    projectId: string,
    opts: { integration?: string; repo?: string },
  ): Promise<{ integration: string; repo: string; label: string; git: GitProvider; scrub: (text: string) => string }> {
    const ref = opts.integration ?? 'repo_host';
    const row = this.roleRow(ref, projectId) ?? this.deps.integrations.rowOf(ref, { projectId });
    if (!this.usable(row, projectId)) {
      throw HttpError.badRequest(
        `integration ${row.name} is not usable by this project (disabled, not allowed or named by none of its roles)`,
        { reason: 'not_usable' },
      );
    }
    if (!row.kinds.includes('git')) throw HttpError.badRequest(`integration ${row.name} is not a git integration`);
    const args: Record<string, unknown> = opts.repo === undefined ? {} : { repo: opts.repo };
    const { target, label } = await this.target(
      row,
      { name: 'a git step', target: 'repo' } as IntegrationOpDef,
      args,
      projectId,
    );
    const found = await this.gitOf(row);
    if (!found) throw HttpError.badRequest(`integration ${row.name} (${row.provider}) has no git provider`);
    const { git, cfg } = found;
    return {
      integration: row.name,
      repo: target.repo!,
      label: label ?? target.repo!,
      git,
      scrub: (text) => this.deps.integrations.scrubFor(text, cfg, ERROR_MAX),
    };
  }

  /** `POST /integrations/:ref/ops/:op`. */
  async call(
    ref: string,
    opName: string,
    body: { args?: Readonly<Record<string, string | number | boolean>>; project?: string },
    caller: OpsCaller,
    actor: string,
  ): Promise<IntegrationOpResult> {
    const done = await this.execute(ref, opName, body, caller, actor, async (raw, { cfg, op }) => {
      const result = this.deps.integrations.scrubAnswer(JSON.parse(JSON.stringify(raw ?? null)), cfg);
      if (JSON.stringify(result).length > RESULT_MAX) {
        throw new HttpError(502, 'unavailable', `${op} answered more than ${RESULT_MAX} bytes: narrow it`, {
          reason: 'result_too_large',
        });
      }
      return result;
    });
    return {
      integration: done.integration,
      op: opName,
      untrusted: done.untrusted,
      result: done.value,
      ms: done.ms,
    };
  }

  /**
   * `GET /integrations/:ref/ci-runs/:run/artifacts/:artifact/zip` (VM-3094): the content of an artifact `ci.artifacts`
   * lists for the run, with that op's right, scope, rate limit, trust verdict and audit event. The provider's token
   * stays here: the caller gets the bytes, not the address they come from.
   */
  async ciArtifact(
    ref: string,
    body: { run: string; artifact: string; repo?: string; project?: string },
    caller: OpsCaller,
    actor: string,
  ): Promise<CiArtifactDownload> {
    const args = { id: body.run, ...(body.repo ? { repo: body.repo } : {}) };
    const call = { args, ...(body.project ? { project: body.project } : {}) };
    const done = await this.execute(ref, CI_ARTIFACTS, call, caller, actor, async (raw, { row, repo }) => {
      const { run, artifacts } = raw as CiArtifacts;
      if (!run) throw HttpError.notFound(`CI run ${body.run} not found`);
      const artifact = artifacts.find((a) => a.id === body.artifact);
      if (!artifact) throw HttpError.notFound(`CI run ${run.id} has no artifact ${body.artifact}`);
      const expired = () =>
        new HttpError(
          404,
          'not_found',
          `artifact ${artifact.name} of CI run ${run.id} expired` +
            `${artifact.expires_at ? ` (kept until ${artifact.expires_at})` : ''}: the host deleted its content`,
          { reason: 'artifact_expired' },
        );
      if (artifact.expired) throw expired();
      if (artifact.size > CI_ARTIFACT_MAX_BYTES) {
        throw new HttpError(
          413,
          'bad_request',
          `artifact ${artifact.name} has ${artifact.size} bytes; the master passes on at most ${CI_ARTIFACT_MAX_BYTES}`,
          { reason: 'too_large' },
        );
      }
      const data = await (await this.gitOf(row))!.git.ciArtifactZip!(repo, artifact.id);
      if (!data) throw expired();
      return { artifact, data: atMost(data, CI_ARTIFACT_MAX_BYTES) };
    }).catch((err: unknown) => {
      // An approved call is made by the master and its answer stored: not for a file of this size.
      throw err instanceof AskRequired ? permissionDenied(err.entry) : err;
    });
    return done.value;
  }

  /**
   * Runs an op as the caller may: scope, rate limit, rights, args and target checked, its answer judged and the call
   * audited. `finish` turns the raw answer into what the caller gets; what it throws counts as the call's failure.
   */
  private async execute<T>(
    ref: string,
    opName: string,
    body: { args?: Readonly<Record<string, string | number | boolean>>; project?: string },
    caller: OpsCaller,
    actor: string,
    finish: (
      raw: unknown,
      ctx: { cfg: IntegrationConfig; op: string; row: IntegrationRow; repo: string },
    ) => Promise<T>,
  ): Promise<{ integration: string; untrusted: boolean; value: T; ms: number }> {
    const started = this.now();
    let projectId: string | null = null;
    const entry = {
      integration: ref,
      integration_id: null as string | null,
      op: opName,
      target: null as string | null,
      untrusted: false,
      trust_reason: null as string | null,
    };
    let cfg: IntegrationConfig | undefined;
    try {
      projectId = this.projectOf(caller, body.project);
      this.rateCheck(caller);
      const row = this.rowFor(ref, caller, projectId);
      entry.integration = row.name;
      entry.integration_id = row.id;
      const op = this.catalog(row).find((o) => o.name === opName);
      if (!op) {
        throw new HttpError(
          404,
          'not_found',
          opName === CI_ARTIFACTS
            ? `integration ${row.name} (${row.provider}) has no CI artifacts to read: only GitHub Actions has them here`
            : `integration ${row.name} has no op ${opName}`,
          { reason: 'unknown_op' },
        );
      }
      entry.untrusted = op.untrusted ?? true;
      this.allowed(caller, op.write, projectId, { throws: true });
      const args = this.args(op, body.args ?? {});
      const found = await this.target(row, op, args, projectId);
      const { record } = found;
      let target: IntegrationOpTarget = found.target;
      entry.target = found.label;
      if (op.kind === 'tracker' && projectId) this.projectRepo(projectId, args.repo);
      try {
        await this.deps.integrations.prepare(row); // external secret refs (VM-852)
        cfg = this.deps.integrations.adapterConfig(row);
      } catch (err) {
        throw new HttpError(502, 'unavailable', this.deps.integrations.scrubFor(String(err), undefined), {
          reason: 'integration_failed',
        });
      }
      if (op.kind === 'tracker') {
        const scoped = this.trackerTarget(row, cfg, op, args, projectId);
        target = scoped.target;
        entry.target = scoped.label;
      }
      let raw: unknown;
      let value: T;
      try {
        raw = await op.run(cfg, args, target);
        value = await finish(raw, { cfg, op: op.name, row, repo: target.repo ?? '' });
      } catch (err) {
        if (err instanceof HttpError) throw err; // the op refused its args
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpError(502, 'unavailable', this.deps.integrations.scrubFor(msg, cfg, ERROR_MAX), {
          reason: 'integration_failed',
        });
      }
      if (op.trust) {
        // VM-1538: the op judges this answer (CI output of the project's own workflows on protected refs is trusted).
        const verdict = op.trust(raw ?? null, { repo: target.repo ?? '', record });
        entry.untrusted = !verdict.trusted;
        entry.trust_reason = verdict.reason;
      }
      const ms = this.now() - started;
      this.audit(caller, actor, entry, projectId, 'ok', ms);
      return { integration: row.name, untrusted: entry.untrusted, value, ms };
    } catch (err) {
      const status = err instanceof HttpError ? `${err.statusCode} ${err.code}` : 'error';
      this.audit(caller, actor, entry, projectId, status, this.now() - started);
      throw err;
    }
  }
}

/** `data`, failing once it is longer than `max` bytes: the size a host lists is only its word. */
async function* atMost(data: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<Uint8Array> {
  let size = 0;
  for await (const chunk of data) {
    size += chunk.byteLength;
    if (size > max) throw new Error(`more than ${max} bytes`);
    yield chunk;
  }
}

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/** Whether the integration mirrors the project's git provider `git`. */
const hostsProject = (row: IntegrationRow, git: string | undefined): boolean =>
  row.migrated_table === 'git_providers' && row.migrated_key === git;
