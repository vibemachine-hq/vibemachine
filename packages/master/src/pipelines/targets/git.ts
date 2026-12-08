/**
 * The `git` pipeline target (SPEC §17.45.2, task VM-1359): a git operation the master runs through the project's repo
 * host (its `repo_host` role or the step's `integration`) with that integration's credentials, which never reach the
 * step's env or log. Nothing is ever force-pushed: branch protection and rulesets of the host apply to the
 * integration's account (a GitHub App allowed to bypass `main`'s protection merges there; one that is not fails with
 * the host's message).
 *
 * - `merge {from, into, message?}`: a merge commit of `from` into `into` (also where a fast-forward would do); `from`
 *   already in `into` succeeds without a commit (`merged=false`); a conflict changes nothing and fails the step with
 *   the paths `from` changes. Outputs `sha` (the head of `into` afterwards) and `merged`.
 * - `tag {name, ref, message?}`: `name` at the commit `ref` names, annotated with `message`; an existing tag fails the
 *   step (never moved). Outputs `tag` and `sha`.
 * - `check_ci {ref}`: every check (check runs and commit statuses) of the commit `ref` names is green, else the step
 *   fails naming the failing and still running ones (retry the step to wait for running ones). Outputs `sha`.
 *
 * Fields may hold placeholders (`{{steps.version.outputs.tag}}`), filled before the step runs.
 */
import type {
  CreateTagResult,
  GitIdentity,
  GitProvider,
  MergeBranchResult,
  PipelineCheck,
  PipelineStep,
} from '@vibem/shared';
import type {
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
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
}

type GitSettings = NonNullable<PipelineStep['target']['git']>;

/** Paths of a conflict listed in the error; the rest are counted. */
const CONFLICT_PATHS = 20;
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
        return [
          {
            check,
            status: 'ok',
            detail: `would merge ${t.from} (${short(from)}) into ${t.into} (${short(into)}) in ${where} with a merge commit, never forced`,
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
      if (!g.commitChecks) return [{ check, status: 'error', detail: `${target.integration} reports no CI checks` }];
      if (later(t.ref)) return [{ check, status: 'ok', detail: `would check CI of ${t.ref} in ${where}` }];
      const checks = await g.commitChecks(target.repo, t.ref!);
      if (!checks) return [{ check, status: 'error', detail: `${where}: ref ${t.ref} not found` }];
      const v = verdict(checks.checks);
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
        ctx.log(`merging ${t.from} into ${t.into} in ${where}\n`);
        const r: MergeBranchResult = await g.mergeBranch({
          repo: target.repo,
          head: t.from!,
          base: t.into!,
          title,
          noFastForward: true,
          ...(identity ? { identity } : {}),
        });
        if (r.status === 'missing') return { exit_code: 1, error: r.message };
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
        return { exit_code: 0, output: `tag=${t.name}\nsha=${r.sha}\n` };
      }
      if (!g.commitChecks) return { exit_code: 1, error: `${target.integration} reports no CI checks` };
      const checks = await g.commitChecks(target.repo, t.ref!);
      if (!checks) return { exit_code: 1, error: `ref ${t.ref} not found in ${target.label}` };
      for (const c of checks.checks) {
        ctx.log(
          `${c.state.padEnd(7)} ${c.name}${c.description ? ` — ${c.description}` : ''}${c.url ? ` ${c.url}` : ''}\n`,
        );
      }
      const v = verdict(checks.checks);
      ctx.log(`CI of ${t.ref} (${checks.sha}): ${v.text}\n`);
      if (!v.ok) return { exit_code: 1, error: `CI of ${t.ref} (${short(checks.sha)}) is not green: ${v.text}` };
      return { exit_code: 0, output: `sha=${checks.sha}\n` };
    } catch (err) {
      return { exit_code: 1, error: target.scrub(message(err)) };
    }
  }

  /** The commit a branch names (a branch head needs no CI read access), else a tag or commit through the checks. */
  private async sha(g: GitProvider, repo: string, ref: string): Promise<string | null> {
    const head = g.branchHead ? await g.branchHead(repo, ref) : null;
    if (head) return head;
    return g.commitChecks ? ((await g.commitChecks(repo, ref))?.sha ?? null) : null;
  }
}

const pick = (t: GitSettings) => ({
  ...(t.integration ? { integration: t.integration } : {}),
  ...(t.repo ? { repo: t.repo } : {}),
});

const short = (sha: string | null) => (sha && /^[0-9a-f]{12,}$/.test(sha) ? sha.slice(0, 12) : (sha ?? '?'));

/** The settings with placeholders filled; a filled ref that is no valid ref fails the step. */
function fillAll(t: GitSettings, ctx: PipelineStepContext): GitSettings {
  const out: Record<string, unknown> = { ...t };
  for (const k of ['from', 'into', 'name', 'ref', 'message'] as const) {
    const v = t[k];
    if (v === undefined) continue;
    const filled = fill(v, ctx, (x) => x).trim();
    if (k !== 'message' && !REF.test(filled)) {
      throw new Error(`${k} ${JSON.stringify(filled.slice(0, 100))} is not a valid branch, tag or commit`);
    }
    if (!filled) throw new Error(`${k} is empty after its placeholders were filled`);
    out[k] = filled;
  }
  return out as GitSettings;
}

/** Green when every check succeeded (none reported = green); else the failing and pending ones by name. */
export function verdict(checks: readonly { name: string; state: string }[]): { ok: boolean; text: string } {
  const failing = checks.filter((c) => c.state === 'failure').map((c) => c.name);
  const pending = checks.filter((c) => c.state === 'pending').map((c) => c.name);
  if (!failing.length && !pending.length) {
    return { ok: true, text: checks.length ? `${checks.length} checks green` : 'no checks reported' };
  }
  return {
    ok: false,
    text: [
      failing.length ? `failing: ${failing.join(', ')}` : '',
      pending.length ? `still running: ${pending.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('; '),
  };
}
