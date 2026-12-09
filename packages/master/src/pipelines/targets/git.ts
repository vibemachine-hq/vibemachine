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
 *   the paths `from` changes; with `expect` (a commit, e.g. the sha a `check_ci` step output) a `from` that moved
 *   since changes nothing and fails the step. Outputs `sha` (the head of `into` afterwards) and `merged`.
 * - `tag {name, ref, message?}`: `name` at the commit `ref` names, annotated with `message`; an existing tag fails the
 *   step (never moved). Outputs `tag` and `sha`.
 * - `check_ci {ref, check?}`: every check (check runs and commit statuses) of the commit `ref` names is green, else the
 *   step fails naming the failing and still running ones (retry the step to wait for running ones); with `check` only
 *   the checks of that name count and there must be one (VM-1388: the `Nightly gate` of develop). Outputs `sha`.
 * - `read_file {ref, path, field?}` (VM-1361): the file `path` on the branch `ref`; with `field` the value of that
 *   dotted key of the JSON file (a string, number or boolean), else the whole file, which must be one line. Outputs
 *   `value` and `blob` (the file's blob sha). A missing file, an invalid JSON or a missing field fails the step.
 * - `check_tag {name}` (VM-1361): fails when the tag `name` exists already (a release refuses a version that was
 *   tagged before, before it merges anything). Outputs `tag`.
 *
 * A merge that moved `into` and a created tag are reported to `onRefWritten` (VM-1389: auto mirrors of the repo get
 * them, e.g. the private backup gets `main` of the nightly promotion and the release tags).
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
  /** A step moved a branch or created a tag of the project repo `repo` (VM-1389: auto mirror pushes); never throws. */
  onRefWritten?(projectId: string, repo: string, ref: { branch: string } | { tag: string }): void;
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
        const how = t.fast_forward ? ', fast-forward where possible, else a merge commit' : ' with a merge commit';
        const pinned = t.expect ? ` only while ${t.from} is ${t.expect}` : '';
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
      if (later(t.ref)) return [{ check, status: 'ok', detail: `would check CI of ${t.ref} in ${where}` }];
      const checks = await g.commitChecks(target.repo, t.ref!);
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
        if (t.expect) {
          // Merge exactly what was checked: a branch that moved since (new commits, untested) changes nothing.
          const now = await this.sha(g, target.repo, t.from!);
          if (!now || !(now === t.expect || (t.expect.length >= 7 && now.startsWith(t.expect)))) {
            return {
              exit_code: 1,
              error: `${t.from} is ${short(now)} now, not the expected ${short(t.expect)}: nothing merged`,
            };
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
      const checks = await g.commitChecks(target.repo, t.ref!);
      if (!checks) return { exit_code: 1, error: `ref ${t.ref} not found in ${target.label}` };
      for (const c of checks.checks) {
        ctx.log(
          `${c.state.padEnd(7)} ${c.name}${c.description ? ` — ${c.description}` : ''}${c.url ? ` ${c.url}` : ''}\n`,
        );
      }
      const v = verdict(checks.checks, t.check);
      ctx.log(`CI of ${t.ref} (${checks.sha})${t.check ? ` [${t.check}]` : ''}: ${v.text}\n`);
      if (!v.ok) return { exit_code: 1, error: `CI of ${t.ref} (${short(checks.sha)}) is not green: ${v.text}` };
      return { exit_code: 0, output: `sha=${checks.sha}\n` };
    } catch (err) {
      return { exit_code: 1, error: target.scrub(message(err)) };
    }
  }

  private written(projectId: string, target: GitStepTarget, ref: { branch: string } | { tag: string }): void {
    try {
      this.opts.onRefWritten?.(projectId, target.label, ref);
    } catch {
      // A mirror trigger never fails the step that already changed the repo.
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
  for (const k of ['from', 'into', 'name', 'ref', 'message', 'expect'] as const) {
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

/** Green when every check succeeded (none reported = green); else the failing and pending ones by name. */
export function verdict(all: readonly { name: string; state: string }[], only?: string): { ok: boolean; text: string } {
  // `check` (VM-1388): only that check counts, and a commit without it is not green.
  const checks = only === undefined ? all : all.filter((c) => c.name === only);
  if (only !== undefined && !checks.length) return { ok: false, text: `no check named ${only}` };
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
