/**
 * The `git` pipeline target (SPEC §17.45.2, task VM-1359): a git operation the master runs through the project's repo
 * host (its `repo_host` role or the step's `integration`) with that integration's credentials, which never reach the
 * step's env or log. Nothing is ever force-pushed: branch protection and rulesets of the host apply to the
 * integration's account (a GitHub App allowed to bypass `main`'s protection merges there; one that is not fails with
 * the host's message).
 *
 * - `merge {from, into, message?, fast_forward?, expect?}`: a merge commit of `from` into `into` (also where a
 *   fast-forward would do, unless `fast_forward`: then `into` just moves to `from` when it can, VM-1388); `from`
 *   already in `into` succeeds without a commit (`merged=false`); a conflict changes nothing and fails the step with
 *   the paths `from` changes; with `expect` (a commit, e.g. the sha a `check_ci` step output) exactly that commit of
 *   `from` is merged, also when `from` moved on since (VM-1405: hosts with `capabilities.mergeCommit`; it must be one
 *   of `from`'s last 100 commits); a host that merges only branch heads then changes nothing and fails the step.
 *   Outputs `sha` (the head of `into` afterwards) and `merged`.
 * - `tag {name, ref, message?}`: `name` at the commit `ref` names, annotated with `message`; an existing tag fails the
 *   step (never moved). Outputs `tag` and `sha`.
 * - `check_ci {ref, check?}`: every check (check runs and commit statuses) of the commit `ref` names is green, else the
 *   step fails naming the failing and still running ones (retry the step to wait for running ones); with `check` only
 *   the checks of that name count and there must be one (VM-1388: the `Nightly gate` of develop). With `search`
 *   (VM-1405) the newest of the last `search` commits of `ref` whose `check` is green counts: develop moves on all
 *   day, the gate tested one commit at night; none green fails the step — or with `on_not_green: end_run` (VM-1563)
 *   ends the run as succeeded, the later steps skipped with the reason (which names the head's gate and links its
 *   newest run). A named check's newest completed run decides (all runs are read): a green one counts while a newer
 *   run of it is still going. Outputs `sha` (and with `search` `head`, the tip of `ref`, and `behind`, how many commits
 *   newer it is).
 * - `read_file {ref, path, field?}` (VM-1361): the file `path` on the branch `ref`; with `field` the value of that
 *   dotted key of the JSON file (a string, number or boolean), else the whole file, which must be one line. Outputs
 *   `value` and `blob` (the file's blob sha). A missing file, an invalid JSON or a missing field fails the step.
 * - `run_ci {workflow, ref, inputs?}` (VM-1563): starts the CI workflow `workflow` (a manual trigger: GitHub
 *   `workflow_dispatch`, the integration needs Actions: Read and write) on the branch `ref` with `inputs`, e.g. the
 *   nightly-dispatch pipeline's fallback Nightly. Outputs `run_id` (empty when the host does not name it yet) and `url`.
 * - `wait_ci {workflow, ref, run_id?, sha?}` (VM-1846): waits until a CI workflow run completes — the run `run_id`
 *   (what a `run_ci` step output), else the newest run of `workflow` on the branch `ref` (of the commit `sha` when given;
 *   none listed yet = it keeps waiting: the Images run of a push to main appears a few seconds after it). It polls every
 *   30 s until the step's `timeout_minutes`; a host that fails now and then is asked again (up to
 *   {@link WAIT_ERRORS_MAX} errors in a row). A conclusion other than `success` fails the step with the run's URL and
 *   failed jobs. Outputs `run_id`, `conclusion`, `url`, `sha` and `tags` (the tags at the run's commit, space-separated,
 *   e.g. the `X.Y.Z-nightly.YYYYMMDD` the Images run of main wrote; empty when the host cannot list them).
 * - `check_tag {name}` (VM-1361): fails when the tag `name` exists already (a release refuses a version that was
 *   tagged before, before it merges anything). Outputs `tag`.
 * - `set_version {ref, version, bump?, files, message?}` (VM-1479): the branch `ref`'s version is `version` of the first
 *   file (a package.json); every file gets the new one in one commit through the repo host (`commitFiles`, never
 *   forced): a JSON file its first `"version"`, another file its first `VERSION = '…'`, and each must hold the current
 *   version there (files out of step fail the step, nothing is written). `bump: patch`: the next patch of `version`
 *   (of a pre-release: its X.Y.Z), nothing written when the branch is there or beyond already — the release moves
 *   develop past the version it tagged. Without `bump`: exactly `version`, refused unless higher than the branch's
 *   (a minor or major bump by hand). Outputs `version` (the branch's now), `previous`, `sha` (the commit, empty when
 *   nothing was written) and `changed`.
 *
 * A merge that moved `into` and a created tag are reported to `onRefWritten` (VM-1389: auto mirrors of the repo get
 * them, e.g. the private backup gets `main` of the nightly promotion and the release tags).
 *
 * Fields may hold placeholders (`{{steps.version.outputs.tag}}`), filled before the step runs.
 */
import {
  type CiRunInfo,
  type CreateTagResult,
  type GitIdentity,
  type GitProvider,
  GitProviderError,
  type MergeBranchResult,
  type PipelineCheck,
  type PipelineStep,
} from '@vibem/shared';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { compareVersions } from '@vibem/node';
import { fill } from './http.js';

export interface GitStepTarget {
  integration: string;
  /** The repo's name at the provider. */
  repo: string;
  /** The project's repo name (for messages). */
  label: string;
  git: GitProvider;
  /** Removes the integration's credentials from a message. */
  scrub(text: string): string;
}

export interface GitTargetOptions {
  /** The integration, repo and provider of a step (`IntegrationOpsService.gitTarget`); throws a readable error. */
  resolve(projectId: string, opts: { integration?: string; repo?: string }): Promise<GitStepTarget>;
  /** The project's commit identity (`git.identity`, VM-1337) for merge commits and annotated tags. */
  identity?(projectId: string): GitIdentity | undefined;
  /** A step moved a branch or created a tag of the project repo `repo` (VM-1389: auto mirror pushes); never throws. */
  onRefWritten?(projectId: string, repo: string, ref: { branch: string } | { tag: string }): void;
  /** `wait_ci`: how often the run is read (default 30 s; tests pass a few ms). */
  pollMs?: number;
  /** `wait_ci`: waits `ms` or until `signal` aborts (tests inject a fake). */
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

type GitSettings = NonNullable<PipelineStep['target']['git']>;

/** Paths of a conflict listed in the error; the rest are counted. */
const CONFLICT_PATHS = 20;
/** How far back `expect` may lie on `from` (VM-1405; `check_ci` `search` is at most 100 too). */
const EXPECT_SEARCH = 100;
/** `wait_ci`: provider errors in a row before the step fails (a short outage does not end a 3-hour wait). */
export const WAIT_ERRORS_MAX = 10;
/** Tags at a commit whose release `wait_ci` looks for at most. */
const RELEASE_TAGS = 5;
const WAIT_POLL_MS = 30_000;
const SHA = /^[0-9a-f]{7,64}$/;
const RUN_ID = /^\d{1,20}$/;
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/;

function settings(step: PipelineStep): GitSettings {
  const t = step.target.git;
  if (!t) throw new Error(`step ${step.name} is not a git step`);
  return t;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class GitTarget implements PipelineTargetRunner {
  constructor(private readonly opts: GitTargetOptions) {}

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    return pipeline.project_id
      ? []
      : [`step ${step.name}: git steps act on a project's repos: global pipelines have none`];
  }

  async dryRun(step: PipelineStep, pipeline: PipelineTargetPipeline): Promise<PipelineCheck[]> {
    const check = 'git';
    const problems = this.validate(step, pipeline);
    if (problems.length) return problems.map((detail) => ({ check, status: 'error' as const, detail }));
    const t = settings(step);
    let target: GitStepTarget;
    try {
      target = await this.opts.resolve(pipeline.project_id!, pick(t));
    } catch (err) {
      return [{ check, status: 'error', detail: message(err) }];
    }
    const where = `${target.label} on ${target.integration}`;
    const g = target.git;
    // Placeholders are filled only in a run: say so instead of looking them up.
    const later = (v: string | undefined) => !!v && v.includes('{{');
    const head = async (ref: string) => (later(ref) ? 'filled at run time' : await this.sha(g, target.repo, ref));
    try {
      if (t.action === 'merge') {
        if (!g.mergeBranch) return [{ check, status: 'error', detail: `${target.integration} cannot merge branches` }];
        const from = await head(t.from!);
        const into = await head(t.into!);
        const missing = [
          ...(from === null ? [`branch ${t.from} not found`] : []),
          ...(into === null ? [`branch ${t.into} not found`] : []),
        ];
        if (missing.length) return [{ check, status: 'error', detail: `${where}: ${missing.join(', ')}` }];
        const how = t.fast_forward ? ', fast-forward where possible, else a merge commit' : ' with a merge commit';
        const pinned = t.expect ? ` exactly at ${t.expect}` : '';
        return [
          {
            check,
            status: 'ok',
            detail: `would merge ${t.from} (${short(from)}) into ${t.into} (${short(into)}) in ${where}${pinned}${how}, never forced`,
          },
        ];
      }
      if (t.action === 'tag') {
        if (!g.createTag) return [{ check, status: 'error', detail: `${target.integration} cannot create tags` }];
        const at = await head(t.ref!);
        if (at === null) return [{ check, status: 'error', detail: `${where}: ref ${t.ref} not found` }];
        const exists = later(t.name) || !g.tagSha ? null : await g.tagSha(target.repo, t.name!);
        if (exists) {
          return [{ check, status: 'error', detail: `${where}: tag ${t.name} exists already (at ${short(exists)})` }];
        }
        return [
          {
            check,
            status: 'ok',
            detail: `would tag ${t.ref} (${short(at)}) as ${t.name}${t.message ? ' (annotated)' : ''} in ${where}`,
          },
        ];
      }
      if (t.action === 'read_file') {
        if (!g.readFile) return [{ check, status: 'error', detail: `${target.integration} cannot read files` }];
        if (later(t.ref)) return [{ check, status: 'ok', detail: `would read ${t.path} of ${t.ref} in ${where}` }];
        const file = await g.readFile({ repo: target.repo, path: t.path!, branch: t.ref! });
        if (!file) return [{ check, status: 'error', detail: `${where}: ${t.path} not found on ${t.ref}` }];
        const v = fileValue(file.content, t);
        if ('error' in v) return [{ check, status: 'error', detail: `${where}: ${v.error}` }];
        return [
          {
            check,
            status: 'ok',
            detail: `${t.path}${t.field ? ` ${t.field}` : ''} of ${t.ref} in ${where} now: ${v.value}`,
          },
        ];
      }
      if (t.action === 'set_version') {
        if (!g.readFile) return [{ check, status: 'error', detail: `${target.integration} cannot read files` }];
        if (later(t.ref)) return [{ check, status: 'ok', detail: `would set the version on ${t.ref} in ${where}` }];
        const p = await this.versionPlan(g, target.repo, t, later(t.version) ? null : t.version!);
        if ('error' in p) return [{ check, status: 'error', detail: `${where}: ${p.error}` }];
        const files = `${t.files!.length} file${t.files!.length === 1 ? '' : 's'}`;
        if (!p.to) {
          const what = t.bump === 'patch' ? `the patch after ${t.version}` : t.version;
          return [
            { check, status: 'ok', detail: `${t.ref} in ${where} is ${p.current} now; would set ${what} in ${files}` },
          ];
        }
        return [
          {
            check,
            status: 'ok',
            detail:
              'skip' in p
                ? `${t.ref} in ${where} is ${p.current} already: ${p.skip}`
                : `would set ${t.ref} from ${p.current} to ${p.to} in ${files} in ${where} (one commit)`,
          },
        ];
      }
      if (t.action === 'run_ci') {
        if (!g.dispatchWorkflow)
          return [{ check, status: 'error', detail: `${target.integration} cannot start CI workflows` }];
        const at = await head(t.ref!);
        if (at === null) return [{ check, status: 'error', detail: `${where}: branch ${t.ref} not found` }];
        return [{ check, status: 'ok', detail: `would start ${t.workflow} on ${t.ref} in ${where}${withInputs(t)}` }];
      }
      if (t.action === 'wait_ci') {
        if (!g.ciRun || !g.ciRuns)
          return [{ check, status: 'error', detail: `${target.integration} cannot read CI runs` }];
        return [{ check, status: 'ok', detail: `would wait for ${waitingFor(t)} in ${where}` }];
      }
      if (t.action === 'check_tag') {
        if (!g.tagSha) return [{ check, status: 'error', detail: `${target.integration} cannot look up tags` }];
        if (later(t.name))
          return [{ check, status: 'ok', detail: `would refuse ${t.name} if it is tagged in ${where}` }];
        const exists = await g.tagSha(target.repo, t.name!);
        return exists
          ? [{ check, status: 'error', detail: `${where}: tag ${t.name} exists already (at ${short(exists)})` }]
          : [{ check, status: 'ok', detail: `tag ${t.name} is free in ${where}` }];
      }
      if (!g.commitChecks) return [{ check, status: 'error', detail: `${target.integration} reports no CI checks` }];
      if (later(t.ref) || later(t.check)) {
        const only = t.check ? ` [${t.check}]` : '';
        return [{ check, status: 'ok', detail: `would check CI of ${t.ref} in ${where}${only}` }];
      }
      if (t.search) {
        if (!g.recentCommits) return [{ check, status: 'error', detail: `${target.integration} cannot list commits` }];
        const found = await this.newestGreen(g, target.repo, t.ref!, t.search, t.check!);
        if ('error' in found) return [{ check, status: 'warn', detail: `${where}: ${found.error}` }];
        return [
          {
            check,
            status: 'ok',
            detail: `newest green ${t.check} of ${t.ref} in ${where} now: ${short(found.sha)}${found.behind ? ` (${found.behind} commits behind the head)` : ' (the head)'}`,
          },
        ];
      }
      const checks = await g.commitChecks(target.repo, t.ref!, { history: !!t.check });
      if (!checks) return [{ check, status: 'error', detail: `${where}: ref ${t.ref} not found` }];
      const v = verdict(checks.checks, t.check);
      return [
        {
          check,
          status: v.ok ? 'ok' : 'warn',
          detail: `CI of ${t.ref} (${short(checks.sha)}) in ${where} now: ${v.text}`,
        },
      ];
    } catch (err) {
      return [{ check, status: 'error', detail: target.scrub(message(err)) }];
    }
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const raw = settings(ctx.step);
    const projectId = ctx.run.project_id ?? ctx.pipeline.project_id;
    if (!projectId) return { exit_code: 1, error: "git steps act on a project's repos: global pipelines have none" };
    const t = fillAll(raw, ctx);
    const target = await this.opts.resolve(projectId, pick(t));
    const where = `${target.label} on ${target.integration}`;
    const g = target.git;
    const identity = this.opts.identity?.(projectId);
    try {
      if (t.action === 'merge') {
        if (!g.mergeBranch) return { exit_code: 1, error: `${target.integration} cannot merge branches` };
        const title = t.message ?? `Merge ${t.from} into ${t.into}`;
        // Merge exactly what was checked (VM-1388); a branch that moved on since gets merged as it was then (VM-1405).
        let at: string | undefined;
        if (t.expect) {
          const expect = t.expect;
          const is = (sha: string) => sha === expect || (expect.length >= 7 && sha.startsWith(expect));
          const now = await this.sha(g, target.repo, t.from!);
          if (!now) return { exit_code: 1, error: `branch ${t.from} not found in ${target.label}` };
          if (!is(now)) {
            // The checked commit is where `into` is already (promoted the night before): nothing to do on any host.
            const into = await this.sha(g, target.repo, t.into!);
            if (into && is(into)) {
              ctx.log(`${t.into} is at the checked commit ${into} already: nothing merged\n`);
              return { exit_code: 0, output: `sha=${into}\nmerged=false\n` };
            }
            if (!g.capabilities.mergeCommit) {
              return {
                exit_code: 1,
                error: `${t.from} is ${short(now)} now, not the expected ${short(expect)}, and ${target.integration} merges only branch heads: nothing merged`,
              };
            }
            const recent = g.recentCommits ? await g.recentCommits(target.repo, t.from!, EXPECT_SEARCH) : null;
            at = recent?.find(is);
            if (!at) {
              return {
                exit_code: 1,
                error: `${short(expect)} is not one of the last ${EXPECT_SEARCH} commits of ${t.from}: nothing merged`,
              };
            }
            ctx.log(`${t.from} moved on to ${short(now)}; merging the checked commit ${at}\n`);
          }
        }
        ctx.log(
          `merging ${t.from} into ${t.into} in ${where}${t.fast_forward ? ' (fast-forward where possible)' : ''}\n`,
        );
        const r: MergeBranchResult = await g.mergeBranch({
          repo: target.repo,
          head: t.from!,
          base: t.into!,
          title,
          noFastForward: !t.fast_forward,
          ...(at ? { sha: at } : {}),
          ...(identity ? { identity } : {}),
        });
        if (r.status === 'missing' || r.status === 'refused') return { exit_code: 1, error: r.message };
        if (r.status === 'conflict') {
          const more = r.files.length > CONFLICT_PATHS ? ` and ${r.files.length - CONFLICT_PATHS} more` : '';
          const paths = r.files.slice(0, CONFLICT_PATHS).join(', ');
          ctx.log(`conflict: ${t.into} is unchanged\n${r.files.join('\n')}\n`);
          return {
            exit_code: 1,
            error: `${t.from} does not merge cleanly into ${t.into}${paths ? `: ${paths}${more}` : ''}`,
          };
        }
        if (r.status === 'up_to_date') {
          const sha = (await this.sha(g, target.repo, t.into!)) ?? '';
          ctx.log(`${t.into} already contains ${t.from}: nothing merged\n`);
          return { exit_code: 0, output: `sha=${sha}\nmerged=false\n` };
        }
        const sha = r.sha ?? (await this.sha(g, target.repo, t.into!)) ?? '';
        ctx.log(`${r.status === 'merged' ? 'merge commit' : 'fast-forward'} ${sha} on ${t.into}\n`);
        this.written(projectId, target, { branch: t.into! });
        return { exit_code: 0, output: `sha=${sha}\nmerged=true\n` };
      }
      if (t.action === 'tag') {
        if (!g.createTag) return { exit_code: 1, error: `${target.integration} cannot create tags` };
        ctx.log(`tagging ${t.ref} as ${t.name} in ${where}\n`);
        const r: CreateTagResult = await g.createTag({
          repo: target.repo,
          name: t.name!,
          ref: t.ref!,
          ...(t.message ? { message: t.message } : {}),
          ...(identity ? { identity } : {}),
        });
        if (r.status === 'missing') return { exit_code: 1, error: r.message };
        if (r.status === 'exists') {
          return {
            exit_code: 1,
            error: `tag ${t.name} exists already${r.sha ? ` (at ${short(r.sha)})` : ''}: tags are never moved`,
          };
        }
        ctx.log(`tag ${t.name} at ${r.sha}\n`);
        this.written(projectId, target, { tag: t.name! });
        return { exit_code: 0, output: `tag=${t.name}\nsha=${r.sha}\n` };
      }
      if (t.action === 'read_file') {
        if (!g.readFile) return { exit_code: 1, error: `${target.integration} cannot read files` };
        const file = await g.readFile({ repo: target.repo, path: t.path!, branch: t.ref! });
        if (!file) return { exit_code: 1, error: `${t.path} not found on ${t.ref} in ${target.label}` };
        const v = fileValue(file.content, t);
        if ('error' in v) return { exit_code: 1, error: v.error };
        ctx.log(`${t.path}${t.field ? ` ${t.field}` : ''} of ${t.ref} in ${where}: ${v.value}\n`);
        return { exit_code: 0, output: `value=${v.value}\nblob=${file.sha}\n` };
      }
      if (t.action === 'set_version') {
        if (!g.readFile) return { exit_code: 1, error: `${target.integration} cannot read files` };
        const p = await this.versionPlan(g, target.repo, t, t.version!);
        if ('error' in p) return { exit_code: 1, error: p.error };
        if ('skip' in p || !p.to) {
          ctx.log(`${t.ref} in ${where} is ${p.current}: ${'skip' in p ? p.skip : 'nothing to do'}\n`);
          return { exit_code: 0, output: `version=${p.current}\nprevious=${p.current}\nsha=\nchanged=false\n` };
        }
        ctx.log(`setting ${t.ref} from ${p.current} to ${p.to} in ${where}: ${t.files!.join(', ')}\n`);
        const r = await g.commitFiles({
          repo: target.repo,
          branch: t.ref!,
          message: t.message ?? `chore(release): version ${p.to}`,
          files: p.files,
          ...(identity ? { author: identity } : {}),
        });
        ctx.log(r.commit ? `commit ${r.commit} on ${t.ref}\n` : `nothing changed on ${t.ref}\n`);
        if (r.commit) this.written(projectId, target, { branch: t.ref! });
        return {
          exit_code: 0,
          output: `version=${p.to}\nprevious=${p.current}\nsha=${r.commit ?? ''}\nchanged=${r.commit ? 'true' : 'false'}\n`,
        };
      }
      if (t.action === 'run_ci') {
        if (!g.dispatchWorkflow) return { exit_code: 1, error: `${target.integration} cannot start CI workflows` };
        const res = await g.dispatchWorkflow(target.repo, {
          workflow: t.workflow!,
          ref: t.ref!,
          ...(t.inputs ? { inputs: t.inputs } : {}),
        });
        ctx.log(
          res.run
            ? `started ${t.workflow} on ${t.ref} in ${where}: run ${res.run.id} ${res.run.url}\n`
            : `started ${t.workflow} on ${t.ref} in ${where} (the run is not listed yet: ${res.runs_url})\n`,
        );
        return { exit_code: 0, output: `run_id=${res.run?.id ?? ''}\nurl=${res.run?.url ?? res.runs_url}\n` };
      }
      if (t.action === 'wait_ci') return await this.waitCi(ctx, t, target);
      if (t.action === 'check_tag') {
        if (!g.tagSha) return { exit_code: 1, error: `${target.integration} cannot look up tags` };
        const exists = await g.tagSha(target.repo, t.name!);
        if (exists) {
          return { exit_code: 1, error: `tag ${t.name} exists already (at ${short(exists)}) in ${target.label}` };
        }
        ctx.log(`tag ${t.name} does not exist yet in ${where}\n`);
        return { exit_code: 0, output: `tag=${t.name}\n` };
      }
      if (!g.commitChecks) return { exit_code: 1, error: `${target.integration} reports no CI checks` };
      if (t.search) {
        if (!g.recentCommits) return { exit_code: 1, error: `${target.integration} cannot list commits` };
        const found = await this.newestGreen(g, target.repo, t.ref!, t.search, t.check!, (l) => ctx.log(`${l}\n`));
        if ('error' in found) {
          return t.on_not_green === 'end_run'
            ? { exit_code: 0, end_run: found.error }
            : { exit_code: 1, error: found.error };
        }
        ctx.log(
          found.behind
            ? `${t.ref} moved on by ${found.behind} commits since; the newest green ${t.check} is ${found.sha}\n`
            : `the head of ${t.ref} (${found.sha}) has a green ${t.check}\n`,
        );
        return { exit_code: 0, output: `sha=${found.sha}\nhead=${found.head}\nbehind=${found.behind}\n` };
      }
      const checks = await g.commitChecks(target.repo, t.ref!, { history: !!t.check });
      if (!checks) return { exit_code: 1, error: `ref ${t.ref} not found in ${target.label}` };
      for (const c of checks.checks) {
        ctx.log(
          `${c.state.padEnd(7)} ${c.name}${c.description ? ` — ${c.description}` : ''}${c.url ? ` ${c.url}` : ''}\n`,
        );
      }
      const v = verdict(checks.checks, t.check);
      ctx.log(`CI of ${t.ref} (${checks.sha})${t.check ? ` [${t.check}]` : ''}: ${v.text}\n`);
      if (!v.ok) {
        const why = `CI of ${t.ref} (${short(checks.sha)}) is not green: ${v.text}`;
        return t.on_not_green === 'end_run' ? { exit_code: 0, end_run: why } : { exit_code: 1, error: why };
      }
      return { exit_code: 0, output: `sha=${checks.sha}\n` };
    } catch (err) {
      return { exit_code: 1, error: target.scrub(message(err)) };
    }
  }

  /**
   * `set_version`: the branch's version (the first file's `version`), the new one (`to`, null when `version` is not
   * known yet: a dry run with a placeholder) and the files rewritten to it; `skip` when the branch is there already.
   */
  private async versionPlan(
    g: GitProvider,
    repo: string,
    t: GitSettings,
    version: string | null,
  ): Promise<
    | { error: string }
    | { current: string; to: null }
    | { current: string; to: string; skip: string }
    | { current: string; to: string; files: { path: string; content: string }[] }
  > {
    const paths = t.files!;
    const contents: string[] = [];
    for (const path of paths) {
      const file = await g.readFile!({ repo, path, branch: t.ref! });
      if (!file) return { error: `${path} not found on ${t.ref}` };
      contents.push(file.content);
    }
    const head = fileValue(contents[0]!, { path: paths[0]!, field: 'version' });
    if ('error' in head) return { error: head.error };
    const current = head.value;
    if (!SEMVER.test(current)) return { error: `the version of ${paths[0]} on ${t.ref} is ${current}, not X.Y.Z` };
    if (version === null) return { current, to: null };
    const plan = targetVersion(current, version, t.bump);
    if ('error' in plan) return { error: plan.error };
    if ('skip' in plan) return { current, to: current, skip: plan.skip };
    const files: { path: string; content: string }[] = [];
    const stale: string[] = [];
    for (const [i, path] of paths.entries()) {
      const edited = versionEdit(path, contents[i]!, current, plan.to);
      if ('error' in edited) stale.push(edited.error);
      else files.push({ path, content: edited.content });
    }
    if (stale.length) return { error: `files out of step with ${current}, nothing written: ${stale.join('; ')}` };
    return { current, to: plan.to, files };
  }

  /** `wait_ci` (VM-1846): polls the run until it completes or the step's signal aborts (timeout, cancel). */
  private async waitCi(ctx: PipelineStepContext, t: GitSettings, target: GitStepTarget): Promise<PipelineStepResult> {
    const g = target.git;
    if (!g.ciRun || !g.ciRuns) return { exit_code: 1, error: `${target.integration} cannot read CI runs` };
    const sleep = this.opts.sleep ?? abortableSleep;
    const pollMs = this.opts.pollMs ?? WAIT_POLL_MS;
    ctx.log(`waiting for ${waitingFor(t)} in ${target.label} on ${target.integration}\n`);
    let seen = '';
    let errors = 0;
    while (!ctx.signal.aborted) {
      let run: CiRunInfo | null;
      try {
        run = t.run_id
          ? await g.ciRun(target.repo, t.run_id)
          : ((
              await g.ciRuns(target.repo, {
                workflow: t.workflow!,
                branch: t.ref!,
                ...(t.sha ? { sha: t.sha } : {}),
                limit: 10,
              })
            )[0] ?? null);
        errors = 0;
      } catch (err) {
        if (!(err instanceof GitProviderError && err.code === 'unavailable') || ++errors >= WAIT_ERRORS_MAX) throw err;
        ctx.log(`${target.scrub(message(err))} (asking again, ${errors} of ${WAIT_ERRORS_MAX})\n`);
        await sleep(pollMs, ctx.signal);
        continue;
      }
      if (!run && t.run_id)
        return { exit_code: 1, error: `run ${t.run_id} of ${t.workflow} not found in ${target.label}` };
      const now = run ? `${run.id}:${run.status}` : 'none';
      if (now !== seen) {
        seen = now;
        ctx.log(
          run ? `${t.workflow} run ${run.id} (${short(run.sha)}): ${run.status} ${run.url}\n` : 'no run listed yet\n',
        );
      }
      if (run?.status === 'completed') return this.waited(ctx, t, target, run);
      await sleep(pollMs, ctx.signal);
    }
    // The executor words the abort (timeout, cancel, shutdown).
    return { exit_code: 1, error: 'stopped while waiting' };
  }

  private async waited(
    ctx: PipelineStepContext,
    t: GitSettings,
    target: GitStepTarget,
    run: CiRunInfo,
  ): Promise<PipelineStepResult> {
    const conclusion = run.conclusion ?? 'unknown';
    if (conclusion !== 'success') {
      const jobs = run.failed_jobs.length ? ` (failed: ${run.failed_jobs.join(', ')})` : '';
      return { exit_code: 1, error: `${t.workflow} run ${run.id} ended ${conclusion}${jobs}: ${run.url}` };
    }
    const tags = run.sha && target.git.tagsAt ? await target.git.tagsAt(target.repo, run.sha) : [];
    if (target.git.tagsAt && run.sha) {
      ctx.log(tags.length ? `tags at ${short(run.sha)}: ${tags.join(' ')}\n` : `no tags at ${short(run.sha)}\n`);
    }
    const release = await this.release(ctx, t, target, tags);
    return {
      exit_code: 0,
      output:
        `run_id=${run.id}\nconclusion=${conclusion}\nurl=${run.url}\nsha=${run.sha}\ntags=${tags.join(' ')}\n` +
        `release=${release}\n`,
    };
  }

  /** The address of the release of `ref` (when that is a tag) or of a tag at the run's commit; `''` without one. */
  private async release(
    ctx: PipelineStepContext,
    t: GitSettings,
    target: GitStepTarget,
    tags: readonly string[],
  ): Promise<string> {
    if (!target.git.releaseUrl) return '';
    const names = t.ref && tags.includes(t.ref) ? [t.ref] : tags.slice(-RELEASE_TAGS).reverse();
    for (const tag of names) {
      try {
        const url = await target.git.releaseUrl(target.repo, tag);
        if (!url) continue;
        ctx.log(`release ${tag}: ${url}\n`);
        return url;
      } catch (err) {
        // The CI result stands without it.
        ctx.log(`the release of ${tag} could not be read: ${target.scrub(message(err))}\n`);
        return '';
      }
    }
    if (names.length) ctx.log(`no release of ${names.join(', ')}\n`);
    return '';
  }

  private written(projectId: string, target: GitStepTarget, ref: { branch: string } | { tag: string }): void {
    try {
      this.opts.onRefWritten?.(projectId, target.label, ref);
    } catch {
      // A mirror trigger never fails the step that already changed the repo.
    }
  }

  /**
   * `check_ci` with `search` (VM-1405): the newest of the last `search` commits of `ref` whose `check` is green; a
   * red, running or missing check on a newer commit is passed over (logged).
   */
  private async newestGreen(
    g: GitProvider,
    repo: string,
    ref: string,
    search: number,
    check: string,
    log: (line: string) => void = () => {},
  ): Promise<{ sha: string; head: string; behind: number } | { error: string }> {
    const shas = await g.recentCommits!(repo, ref, search);
    if (!shas?.length) return { error: `branch ${ref} not found` };
    let headState = '';
    for (const [i, sha] of shas.entries()) {
      const checks = await g.commitChecks!(repo, sha, { history: true });
      const v = verdict(checks?.checks ?? [], check);
      log(`${short(sha)}${i === 0 ? ` (head of ${ref})` : ''}: ${v.text}`);
      if (v.ok) return { sha, head: shas[0]!, behind: i };
      if (i === 0) {
        // What the head's gate says, with a link to its newest run (VM-1563: the red Nightly to look at).
        const url = (checks?.checks ?? [])
          .filter((c) => c.name === check && c.url)
          .sort((a, b) => String(b.completed_at ?? '').localeCompare(String(a.completed_at ?? '')))[0]?.url;
        headState = `; head ${short(sha)}: ${v.text}${url ? ` ${url}` : ''}`;
      }
    }
    return {
      error: `no green ${check} on the last ${shas.length} commits of ${ref} (newest ${short(shas[0]!)}${headState}): nothing to promote`,
    };
  }

  /** The commit a branch names (a branch head needs no CI read access), else a tag or commit through the checks. */
  private async sha(g: GitProvider, repo: string, ref: string): Promise<string | null> {
    const head = g.branchHead ? await g.branchHead(repo, ref) : null;
    if (head) return head;
    return g.commitChecks ? ((await g.commitChecks(repo, ref, { partial: true }))?.sha ?? null) : null;
  }
}

const pick = (t: GitSettings) => ({
  ...(t.integration ? { integration: t.integration } : {}),
  ...(t.repo ? { repo: t.repo } : {}),
});

/** What a `wait_ci` step waits for, in words. */
const waitingFor = (t: GitSettings) =>
  t.run_id
    ? `run ${t.run_id} of ${t.workflow}`
    : `the newest ${t.workflow} run on ${t.ref}${t.sha ? ` of ${SHA.test(t.sha) ? short(t.sha) : t.sha}` : ''}`;

/** The inputs a `run_ci` step sends, for the dry run (placeholders as written: they are filled in a run). */
const withInputs = (t: GitSettings) => {
  const inputs = Object.entries(t.inputs ?? {});
  return inputs.length ? ` with ${inputs.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}` : '';
};

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const short = (sha: string | null) => (sha && /^[0-9a-f]{12,}$/.test(sha) ? sha.slice(0, 12) : (sha ?? '?'));

/** The text fields of a git step that take placeholders; the values of `inputs` do too. */
const PLACEHOLDER_FIELDS = [
  'from',
  'into',
  'name',
  'ref',
  'message',
  'expect',
  'version',
  'run_id',
  'sha',
  'check',
] as const;

/** Every text of a git step that takes placeholders, by field: checked at save, filled by `fillAll` (VM-2318). */
export function placeholderTexts(t: GitSettings): [field: string, text: string][] {
  return [
    ...PLACEHOLDER_FIELDS.flatMap((k): [string, string][] => (t[k] === undefined ? [] : [[k, t[k]]])),
    ...Object.entries(t.inputs ?? {}).map(([k, v]): [string, string] => [`inputs.${k}`, v]),
  ];
}

/** The settings with placeholders filled; a filled ref that is no valid ref fails the step. */
function fillAll(t: GitSettings, ctx: PipelineStepContext): GitSettings {
  const out: Record<string, unknown> = { ...t };
  for (const k of PLACEHOLDER_FIELDS) {
    const v = t[k];
    if (v === undefined) continue;
    const filled = fill(v, ctx, (x) => x).trim();
    if ((k === 'run_id' || k === 'sha') && !filled) {
      throw new Error(`${k} is empty after its placeholders were filled`);
    }
    if (k === 'run_id') {
      if (!RUN_ID.test(filled)) throw new Error(`run_id ${JSON.stringify(filled.slice(0, 100))} is not a run id`);
    } else if (k === 'sha') {
      if (!SHA.test(filled)) throw new Error(`sha ${JSON.stringify(filled.slice(0, 100))} is not a commit sha`);
    } else if (k === 'version') {
      if (!SEMVER.test(filled))
        throw new Error(`version ${JSON.stringify(filled.slice(0, 100))} is not a version X.Y.Z`);
    } else if (k !== 'message' && k !== 'check' && !REF.test(filled)) {
      throw new Error(`${k} ${JSON.stringify(filled.slice(0, 100))} is not a valid branch, tag or commit`);
    }
    if (!filled) throw new Error(`${k} is empty after its placeholders were filled`);
    out[k] = filled;
  }
  // An input is free text for the workflow: sent as filled, an empty value too.
  if (t.inputs) {
    out.inputs = Object.fromEntries(Object.entries(t.inputs).map(([k, v]) => [k, fill(v, ctx, (x) => x)]));
  }
  return out as GitSettings;
}

/** Longest value `read_file` gives as an output. */
const VALUE_MAX = 1000;

/** The output `value` of `read_file`: one JSON field (a string, number or boolean) or the whole one-line file. */
export function fileValue(
  content: string,
  t: { path?: string; field?: string },
): { value: string } | { error: string } {
  let value: string;
  if (t.field) {
    let doc: unknown;
    try {
      doc = JSON.parse(content);
    } catch {
      return { error: `${t.path} is not valid JSON` };
    }
    let cur: unknown = doc;
    for (const key of t.field.split('.')) {
      cur = cur && typeof cur === 'object' && !Array.isArray(cur) ? (cur as Record<string, unknown>)[key] : undefined;
    }
    if (typeof cur !== 'string' && typeof cur !== 'number' && typeof cur !== 'boolean') {
      return {
        error:
          cur === undefined ? `${t.path} has no ${t.field}` : `${t.field} of ${t.path} is no string, number or boolean`,
      };
    }
    value = String(cur).trim();
  } else {
    value = content.trim();
  }
  if (/[\r\n]/.test(value)) return { error: `${t.path}${t.field ? ` ${t.field}` : ''} is more than one line` };
  if (value.length > VALUE_MAX)
    return { error: `${t.path}${t.field ? ` ${t.field}` : ''} is longer than ${VALUE_MAX} characters` };
  if (!value) return { error: `${t.path}${t.field ? ` ${t.field}` : ''} is empty` };
  return { value };
}

/**
 * Green when every check succeeded (none reported = green); else the failing and pending ones by name. With `only`
 * (VM-1388) only the runs of that check count and one must exist; of several runs (VM-1563: `history`) the newest
 * completed one decides, so a green run counts while a newer one of the same name still runs (a second Nightly on the
 * same commit); only running ones = still running.
 */
export function verdict(
  all: readonly { name: string; state: string; completed_at?: string | null }[],
  only?: string,
): { ok: boolean; text: string } {
  const named = only === undefined ? all : all.filter((c) => c.name === only);
  if (only !== undefined && !named.length) return { ok: false, text: `no check named ${only}` };
  const done = named.filter((c) => c.state !== 'pending');
  const newest = [...done].sort((a, b) => String(b.completed_at ?? '').localeCompare(String(a.completed_at ?? '')))[0];
  const checks = only !== undefined && newest ? [newest] : named;
  const failing = checks.filter((c) => c.state === 'failure').map((c) => c.name);
  const pending = checks.filter((c) => c.state === 'pending').map((c) => c.name);
  const running = only !== undefined && newest && done.length < named.length ? '; a newer run is still running' : '';
  if (!failing.length && !pending.length) {
    return { ok: true, text: `${checks.length ? `${checks.length} checks green` : 'no checks reported'}${running}` };
  }
  return {
    ok: false,
    text:
      [
        failing.length ? `failing: ${failing.join(', ')}` : '',
        pending.length ? `still running: ${pending.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; ') + running,
  };
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * The version `set_version` writes (pure, VM-1479): with `bump: patch` the next patch of `version` (a pre-release's
 * X.Y.Z), skipped when `current` is there or beyond; without, exactly `version`, which must be higher than `current`.
 */
export function targetVersion(
  current: string,
  version: string,
  bump: 'patch' | undefined,
): { to: string } | { skip: string } | { error: string } {
  if (!SEMVER.test(version)) return { error: `${version} is not a version X.Y.Z` };
  if (bump === 'patch') {
    const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version)!;
    const to = m[4] ? `${m[1]}.${m[2]}.${m[3]}` : `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
    if (compareVersions(current, to) >= 0) return { skip: `at or beyond ${to} (the version after ${version}) already` };
    return { to };
  }
  if (compareVersions(version, current) <= 0) {
    return { error: `${version} is not higher than the current version ${current}: nothing written` };
  }
  return { to: version };
}

/**
 * `content` with `from` replaced by `to` where the version lives (pure, VM-1479): a JSON file's first `"version"`,
 * another file's first `VERSION = '…'`; an error when that place does not hold `from`.
 */
export function versionEdit(
  path: string,
  content: string,
  from: string,
  to: string,
): { content: string } | { error: string } {
  const re = path.endsWith('.json') ? /("version"\s*:\s*")([^"]*)(")/ : /(\bVERSION\s*=\s*['"])([^'"]*)(['"])/;
  const m = re.exec(content);
  if (!m) return { error: `${path} has no ${path.endsWith('.json') ? '"version"' : "VERSION = '…'"}` };
  if (m[2] !== from) return { error: `${path} is ${m[2]}` };
  return { content: content.replace(re, `$1${to}$3`) };
}
