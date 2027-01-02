/**
 * `publish` steps (SPEC §17.45.12, task VM-3119): a clean export of the checkout becomes one commit on top of another
 * repo's branch.
 *
 * 1. The destination is read first: a taken tag fails the step, a branch whose head VibeMachine did not make stops it
 *    with a card of its own (the owner may go on above those commits; nothing is ever overwritten).
 * 2. The export runs on a node like a `node` step; its folder comes back as a git bundle of one commit without parents,
 *    so file names, links and modes are checked by git itself and nothing is unpacked on the master.
 * 3. The master puts that tree on the destination's head as the configured author and scans the new commit: secrets and
 *    denied paths (`mirrors.*`, as before mirror pushes), large files, private addresses. Any finding fails the step.
 * 4. The run waits for the owner with the diff (`hold`). Approved, exactly that commit is pushed, never forced; when the
 *    destination moved meanwhile, the step begins again and asks again.
 *
 * What was prepared and pushed is kept in `pipeline_publishes`: those commits are the ones VibeMachine made.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline as pipe } from 'node:stream/promises';
import {
  CO_AUTHOR_LINE,
  PIPELINE_RUN_TERMINAL,
  PUBLISH_MAX_FILE_MB,
  type Config,
  type PipelineCheck,
  type PipelineStep,
  type Repo,
} from '@vibem/shared';
import type { PublishState } from '../../db/schema.js';
import type { Repositories } from '../../db/index.js';
import { rangePointers } from '../../git/mirror-lfs.js';
import { findingLine, hostGitleaks, scanRange, scanSummary, type GitleaksRunner } from '../../git/mirror-scan.js';
import { hostGitExec, type GitExec } from '../../git/mirrors.js';
import type {
  PipelineHold,
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import { fill } from './http.js';
import type { NodeSettings, NodeTarget } from './node.js';
import { addedPrivateAddresses, addedSecrets } from './publish-scan.js';

type PublishSettings = NonNullable<PipelineStep['target']['publish']>;

export interface PublishTargetOptions {
  /** Runs the export (`NodeTarget.runOnNode`); absent = no nodes on this master. */
  node?: Pick<NodeTarget, 'runOnNode'>;
  repos: Pick<Repositories, 'repos' | 'pipelineRuns'>;
  /** The export's bundle and the full diff: files of the run. */
  files: {
    read(artifactId: string): Promise<AsyncIterable<Uint8Array>>;
    remove(artifactId: string): Promise<void>;
    /** Keeps the full diff; its artifact id, null when it cannot be kept. */
    keep(input: {
      project_id: string;
      run_id: string;
      name: string;
      text: string;
      actor: string;
    }): Promise<string | null>;
  };
  /** Runs `fn` with what git needs to reach `repo`'s remote: arguments before the command, and env. */
  access<T>(repo: Repo, fn: (args: readonly string[], env: Record<string, string>) => Promise<T>): Promise<T>;
  /** The project's pre-push scan settings (`mirrors.*`). */
  scan(projectId: string): Pick<Config['mirrors'], 'scan_allow' | 'denied_paths'>;
  /** `<data>/publish-cache`: one bare repo per destination. */
  cacheDir: string;
  exec?: GitExec;
  gitleaks?: GitleaksRunner;
  now?: () => number;
}

/** git's empty tree: what a first publish is compared with. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,255}$/;
/** Diff text in the card; the whole diff is an artifact. */
const CARD_DIFF_MAX = 30_000;
const FOREIGN_LISTED = 20;
const FINDINGS_LISTED = 50;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const short = (sha: string) => sha.slice(0, 12);

function settings(step: PipelineStep): PublishSettings {
  const t = step.target.publish;
  if (!t) throw new Error(`step ${step.name} is not a publish step`);
  return t;
}

/** The texts of a publish step that take placeholders. */
export function publishTexts(t: PublishSettings): [field: string, text: string][] {
  return (['branch', 'message', 'tag'] as const).flatMap((k) => (t[k] === undefined ? [] : [[k, t[k]]]));
}

/** A fence no line of `text` closes. */
function fenced(text: string, lang = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${text.trimEnd()}\n${fence}`;
}

/** `<commit>:…` → `*:…`: the commit is new each time, so an allow entry names any. */
const anyCommit = (fingerprint: string) => fingerprint.replace(/^[^:]*:/, '*:');

/** What one attempt works with. */
interface Target {
  t: PublishSettings;
  projectId: string;
  repo: Repo;
  branch: string;
  tag: string | null;
  cache: string;
}

export class PublishTarget implements PipelineTargetRunner {
  private readonly exec: GitExec;
  private readonly gitleaks: GitleaksRunner;
  private readonly now: () => number;

  constructor(private readonly opts: PublishTargetOptions) {
    this.exec = opts.exec ?? hostGitExec;
    this.gitleaks = opts.gitleaks ?? hostGitleaks();
    this.now = opts.now ?? Date.now;
  }

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (pipeline.project_id === null) {
      out.push(`step ${step.name}: a publish step exports a project's repos: global pipelines have none`);
    }
    if (!step.run && !t.dir) out.push(`step ${step.name}: a publish step needs run (the export command) or dir`);
    if (t.ref?.commit && !t.repos?.length) out.push('ref.commit needs repos (which repos the commit is in)');
    return out;
  }

  async dryRun(step: PipelineStep, pipeline: PipelineTargetPipeline): Promise<PipelineCheck[]> {
    const t = settings(step);
    const out: PipelineCheck[] = [];
    try {
      const repo = pipeline.project_id ? this.opts.repos.repos.getByName(pipeline.project_id, t.to) : undefined;
      if (!repo) throw new Error(`the project has no repo ${t.to}`);
      const branch = t.branch ?? repo.merge_to;
      if (branch.includes('{{')) {
        return [{ check: 'destination', status: 'ok', detail: `${repo.name}, branch filled at run time` }];
      }
      const cache = await this.cache(repo);
      const head = await this.head(repo, cache, branch);
      const ours =
        head !== null && this.opts.repos.pipelineRuns.publishedCommits(repo.id, repo.remote, branch).includes(head);
      out.push({
        check: 'destination',
        status: head === null || ours ? 'ok' : 'warn',
        detail:
          head === null
            ? `${repo.name} has no branch ${branch} yet: the first publish creates it`
            : `${repo.name} ${branch} is at ${short(head)}${ours ? '' : ', which VibeMachine did not publish: the step asks before it goes on above it'}`,
      });
    } catch (err) {
      out.push({ check: 'destination', status: 'error', detail: message(err) });
    }
    out.push({ check: 'approval', status: 'ok', detail: 'the owner approves the diff before anything is pushed' });
    return out;
  }

  approved(runId: string, step: string): void {
    const row = this.opts.repos.pipelineRuns.publish(runId, step);
    if (row?.state === 'asked') this.opts.repos.pipelineRuns.setPublishState(runId, step, 'approved');
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const target = await this.target(ctx);
    const { repo, branch } = target;
    const row = this.opts.repos.pipelineRuns.publish(ctx.run.id, ctx.step.name);
    const approved = row?.state === 'approved' && row.repo_id === repo.id && row.remote === repo.remote ? row : null;
    const head = await this.head(repo, target.cache, branch);
    if (approved?.commit_sha) {
      const ready = await this.has(target.cache, approved.commit_sha);
      if (ready && approved.branch === branch && approved.tag === target.tag) {
        // A push that arrived although its answer was lost counts as done.
        if (head === approved.base || head === approved.commit_sha) {
          return this.push(ctx, target, approved.base, approved.commit_sha, head);
        }
        ctx.log(
          `${repo.name} ${branch} moved from ${approved.base ? short(approved.base) : 'nothing'} to ` +
            `${head ? short(head) : 'nothing'} since the diff was approved: preparing it again\n`,
        );
      } else ctx.log('the approved commit is not here any more: preparing it again\n');
    }
    if (target.tag && (await this.tagExists(repo, target.cache, target.tag))) {
      return { exit_code: 1, error: `tag ${target.tag} exists already in ${repo.name}: nothing was published` };
    }
    if (head !== null) {
      await this.fetchHead(repo, target.cache, branch);
      const ours = this.opts.repos.pipelineRuns.publishedCommits(repo.id, repo.remote, branch);
      const accepted = approved !== null && approved.commit_sha === null && approved.base === head;
      if (!ours.includes(head) && !accepted) return this.foreign(ctx, target, head, ours);
      if (accepted) ctx.log(`going on above ${short(head)}, as the owner allowed\n`);
    }
    return this.prepare(ctx, target, head);
  }

  // ── destination ────────────────────────────────────────────────────────────

  private async target(ctx: PipelineStepContext): Promise<Target> {
    const t = settings(ctx.step);
    const projectId = ctx.run.project_id;
    if (!projectId) throw new Error("a publish step exports a project's repos: global pipelines have none");
    const repo = this.opts.repos.repos.getByName(projectId, t.to);
    if (!repo) throw new Error(`the project has no repo ${t.to}`);
    const plain = (field: 'branch' | 'tag', text: string) => {
      const value = fill(text, ctx, (v) => v).replace(/^refs\/(?:heads|tags)\//, '');
      if (!REF.test(value) || value.endsWith('/') || value.endsWith('.lock')) {
        throw new Error(`${field}: ${JSON.stringify(value.slice(0, 100))} is not a ${field} name`);
      }
      return value;
    };
    return {
      t,
      projectId,
      repo,
      branch: t.branch ? plain('branch', t.branch) : repo.merge_to,
      tag: t.tag ? plain('tag', t.tag) : null,
      cache: await this.cache(repo),
    };
  }

  private async cache(repo: Repo): Promise<string> {
    await mkdir(this.opts.cacheDir, { recursive: true, mode: 0o700 });
    const cache = join(this.opts.cacheDir, `${repo.id}.git`);
    await this.exec(['init', '--quiet', '--bare', cache]);
    return cache;
  }

  /** What `ref` of the remote points at; null when it does not exist. */
  private async remoteRef(repo: Repo, cache: string, ref: string): Promise<string | null> {
    const out = await this.opts.access(repo, (args, env) =>
      this.exec([...args, '-C', cache, 'ls-remote', repo.remote, ref], env),
    );
    const line = out.split('\n').find((l) => l.split('\t')[1] === ref);
    return line?.split('\t')[0] ?? null;
  }

  private head(repo: Repo, cache: string, branch: string): Promise<string | null> {
    return this.remoteRef(repo, cache, `refs/heads/${branch}`);
  }

  private async tagExists(repo: Repo, cache: string, tag: string): Promise<boolean> {
    return (await this.remoteRef(repo, cache, `refs/tags/${tag}`)) !== null;
  }

  private async fetchHead(repo: Repo, cache: string, branch: string): Promise<void> {
    const ref = `refs/heads/${branch}`;
    await this.opts.access(repo, (args, env) =>
      this.exec([...args, '-C', cache, 'fetch', '--quiet', '--no-tags', repo.remote, `+${ref}:${ref}`], env),
    );
  }

  private has(cache: string, sha: string): Promise<boolean> {
    return this.exec(['-C', cache, 'cat-file', '-e', `${sha}^{commit}`]).then(
      () => true,
      () => false,
    );
  }

  /** The destination's head is not a commit VibeMachine made: nothing is exported, the owner is asked. */
  private async foreign(
    ctx: PipelineStepContext,
    { repo, branch, cache, projectId, tag }: Target,
    head: string,
    ours: readonly string[],
  ): Promise<PipelineStepResult> {
    const known: string[] = [];
    for (const sha of ours.slice(0, 50)) if (await this.has(cache, sha)) known.push(sha);
    const revs = [head, ...(known.length ? ['--not', ...known] : [])];
    const count = Number((await this.exec(['-C', cache, 'rev-list', '--count', ...revs])).trim()) || 0;
    const list = (
      await this.exec(['-C', cache, 'log', '--format=%h %as %an: %s', `--max-count=${FOREIGN_LISTED}`, ...revs])
    ).trim();
    ctx.log(`${repo.name} ${branch} is at ${head}, which VibeMachine did not publish:\n${list}\n`);
    this.save(ctx, { projectId, repo, branch, tag, base: head, commit: null });
    return held({
      title: `Publish stopped: ${repo.name} ${branch} has commits VibeMachine did not make`,
      approve: 'Go on above them',
      context:
        `${heading(ctx)} stopped before the export: \`${branch}\` of \`${repo.name}\` (${repo.remote}) is at ` +
        `\`${short(head)}\`, and ` +
        (count ? `${count} commit(s) there were not made by a publish:` : 'its head was not made by a publish.') +
        `\n\n${list ? fenced(list) : ''}${count > FOREIGN_LISTED ? `\n\n… ${count - FOREIGN_LISTED} more.` : ''}\n\n` +
        '**Go on above them** keeps these commits and prepares the next one on top; you then see the diff and approve ' +
        'it before anything is pushed. Files they changed get the content of the export, and the diff shows it. ' +
        '**Reject** ends the run; nothing is changed.',
    });
  }

  // ── export, commit, scan ───────────────────────────────────────────────────

  private async prepare(ctx: PipelineStepContext, target: Target, base: string | null): Promise<PipelineStepResult> {
    const { t, repo, branch, tag, cache, projectId } = target;
    const git = (...args: string[]) => this.exec(['-C', cache, ...args]);
    await this.sweep(cache);
    const exported = await this.export(ctx, t);
    if ('result' in exported) return exported.result;
    const ref = `refs/vibem-publish/${ctx.run.id.toLowerCase()}/${ctx.step.name}`;
    await this.take(cache, exported.artifact, ref);
    const tree = (await git('rev-parse', `${ref}^{tree}`)).trim();
    if (tree === EMPTY_TREE) return { exit_code: 1, error: 'the export is empty: nothing was published' };
    const nested = (await git('ls-tree', '-r', '-z', tree)).split('\0').filter((l) => l.startsWith('160000 '));
    if (nested.length) {
      const path = nested[0]!.split('\t')[1] ?? '';
      return {
        exit_code: 1,
        error: `the export holds another git repo (${JSON.stringify(path)}): remove its .git or leave it out`,
      };
    }

    const same = base !== null && (await git('rev-parse', `${base}^{tree}`)).trim() === tree;
    if (same && !tag) {
      const why = `${repo.name} ${branch} has this content already (${short(base)}): nothing to publish`;
      return { exit_code: 0, output: `sha=${base}\nbranch=${branch}\nchanged=false\n`, end_run: why };
    }
    const text = this.message(ctx, t, tag);
    if (!same && ctx.redact(text) !== text) {
      return { exit_code: 1, error: 'the commit message holds a secret VibeMachine knows: nothing was published' };
    }
    const commit = same ? base : await this.commit(cache, t.author, tree, base, text);
    await git('update-ref', ref, commit);

    const scanned = same ? 'no file changes' : await this.scan(ctx, target, base, commit);
    if (typeof scanned !== 'string') return scanned;

    const from = base ?? EMPTY_TREE;
    const diff = async (...args: string[]) =>
      (
        await git(
          '-c',
          'core.quotePath=false',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          ...args,
          from,
          commit,
        )
      ).trim();
    const stat = same ? '' : await diff('--stat=120', '--stat-count=100');
    const patch = same ? '' : ctx.redact(await diff('--no-renames'));
    ctx.log(`${stat}\n`);
    const cut = patch.length > CARD_DIFF_MAX;
    const kept = patch
      ? await this.opts.files
          .keep({
            project_id: projectId,
            run_id: ctx.run.id,
            name: `publish-${ctx.step.name}.diff`,
            text: `${patch}\n`,
            actor: `pipeline:${ctx.run.pipeline_id}`,
          })
          .catch((err: unknown) => {
            ctx.log(`the full diff could not be kept: ${message(err)}\n`);
            return null;
          })
      : null;
    // A diff the owner cannot see whole is not one to approve.
    if (cut && !kept)
      return { exit_code: 1, error: 'the diff is too long for the card and could not be kept as a file' };
    this.save(ctx, { projectId, repo, branch, tag, base, commit });
    const sources = Object.entries(ctx.run.commits ?? {}).map(([name, sha]) => `\`${name}\` at \`${short(sha)}\``);
    return held({
      title: `Publish to ${repo.name} ${branch}${tag ? ` as ${tag}` : ''}?`,
      approve: 'Approve (push it)',
      context: [
        `${heading(ctx)} wants to push one commit to \`${branch}\` of \`${repo.name}\` (${repo.remote}).`,
        '',
        `- From: ${sources.join(', ') || 'the checkout'}`,
        `- Destination now: ${base ? `\`${short(base)}\`` : 'the branch does not exist yet'}`,
        same
          ? '- Files: no changes, only the tag is new'
          : `- Commit: \`${short(commit)}\` by ${t.author.name} (${t.author.email})`,
        ...(tag ? [`- New tag: \`${tag}\``] : []),
        `- Scan: ${scanned}`,
        ...(kept ? [`- Full diff: [publish-${ctx.step.name}.diff](/api/v1/artifacts/${kept}/content)`] : []),
        ...(same ? [] : ['', 'Message:', '', fenced(text), '', 'Changes:', '', fenced(stat)]),
        ...(patch ? ['', fenced(cut ? patch.slice(0, CARD_DIFF_MAX) : patch, 'diff')] : []),
        ...(cut ? ['', '**The diff is cut here**; the full diff above has all of it.'] : []),
        '',
        '**Approve** pushes exactly this commit, never forced. If the destination moves before that, you are asked again ' +
          'with the new diff. **Reject** ends the run; nothing is pushed.',
      ].join('\n'),
    });
  }

  /** Drops the prepared commits of runs that ended without a push. */
  private async sweep(cache: string): Promise<void> {
    const refs = await this.exec(['-C', cache, 'for-each-ref', '--format=%(refname)', 'refs/vibem-publish/']);
    for (const ref of refs.split('\n').filter(Boolean)) {
      const run = this.opts.repos.pipelineRuns.get(ref.split('/')[2]!.toUpperCase());
      if (!run || PIPELINE_RUN_TERMINAL.includes(run.status)) await this.exec(['-C', cache, 'update-ref', '-d', ref]);
    }
  }

  /** The commit message: the step's with its placeholders filled, never with a co-author line. */
  private message(ctx: PipelineStepContext, t: PublishSettings, tag: string | null): string {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const text = t.message ? fill(t.message, ctx, (v) => v) : '';
    const kept = text
      .split(/\r?\n/)
      .filter((line) => !CO_AUTHOR_LINE.test(line))
      .join('\n')
      .trim();
    return kept || `Publish ${tag ?? day}`;
  }

  private async commit(
    cache: string,
    author: PublishSettings['author'],
    tree: string,
    base: string | null,
    text: string,
  ): Promise<string> {
    const args = ['-C', cache, 'commit-tree', tree, ...(base ? ['-p', base] : []), '-m', text];
    const out = await this.exec(args, {
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: author.name,
      GIT_COMMITTER_EMAIL: author.email,
    });
    return out.trim();
  }

  /** Runs the export on a node; the artifact with its bundle, or the failed step. */
  private async export(
    ctx: PipelineStepContext,
    t: PublishSettings,
  ): Promise<{ artifact: string } | { result: PipelineStepResult }> {
    if (!this.opts.node) throw new Error('no nodes on this master');
    const bundle = `vibem-publish-${ctx.run.id.toLowerCase()}-${ctx.step.name}.bundle`;
    const on: NodeSettings = {
      ...(t.node ? { node: t.node } : {}),
      ...(t.repos ? { repos: t.repos } : {}),
      ...(t.ref ? { ref: t.ref } : {}),
      ...(t.memory_mb ? { memory_mb: t.memory_mb } : {}),
    };
    const res = await this.opts.node.runOnNode(ctx, on, {
      what: 'publish',
      command: { script: EXPORT_SCRIPT, display: ctx.step.run ?? `export of ${t.dir}` },
      buildFiles: true,
      collect: bundle,
      env: {
        VIBEM_PUBLISH_BUNDLE: bundle,
        VIBEM_PUBLISH_DIR: t.dir ?? '',
        VIBEM_PUBLISH_RUN: ctx.step.run ?? '',
        VIBEM_PUBLISH_CHECK: t.check ?? '',
      },
    });
    if (res.exit_code !== 0) {
      const error = res.exit_code === CHECK_FAILED ? "the project's check of the export failed" : undefined;
      return { result: { exit_code: res.exit_code, ...(error ? { error } : {}) } };
    }
    if (!res.file) return { result: { exit_code: 1, error: 'the node sent no export' } };
    if ('error' in res.file) return { result: { exit_code: 1, error: `the export did not arrive: ${res.file.error}` } };
    return { artifact: res.file.artifact_id };
  }

  /** The bundle's commit as `ref` of the cache; its objects are checked as they come in. The artifact goes. */
  private async take(cache: string, artifactId: string, ref: string): Promise<void> {
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-publish-'));
    try {
      const file = join(tmp, 'export.bundle');
      await pipe(await this.opts.files.read(artifactId), createWriteStream(file, { mode: 0o600 }));
      await this.exec([
        '-c',
        'protocol.file.allow=always',
        '-c',
        'fetch.fsckObjects=true',
        '-C',
        cache,
        'fetch',
        '--quiet',
        '--no-tags',
        file,
        `+refs/heads/export:${ref}`,
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
      await this.opts.files.remove(artifactId).catch(() => undefined);
    }
  }

  /** The scan's summary, or the failed step. */
  private async scan(
    ctx: PipelineStepContext,
    { t, projectId, cache }: Target,
    base: string | null,
    commit: string,
  ): Promise<string | PipelineStepResult> {
    const exclude = base ? [base] : [];
    const pointers = await rangePointers(this.exec, cache, commit, exclude, ctx.signal);
    if (pointers.length) {
      return {
        exit_code: 1,
        error: `the export holds Git LFS pointers instead of the files (${pointers.length}, e.g. ${JSON.stringify(pointers[0]!.path)})`,
      };
    }
    const project = this.opts.scan(projectId);
    const allow = [...project.scan_allow, ...(t.allow ?? [])];
    const scan = await scanRange({
      exec: this.exec,
      gitleaks: this.gitleaks,
      repoDir: cache,
      tip: commit,
      exclude,
      maxBlobBytes: (t.max_file_mb ?? PUBLISH_MAX_FILE_MB) * 1024 * 1024,
      deniedPaths: project.denied_paths,
      allow,
      log: (line) => ctx.log(`${line}\n`),
    });
    const diff = await this.exec([
      '-C',
      cache,
      '-c',
      'core.quotePath=false',
      'diff',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--unified=0',
      base ?? EMPTY_TREE,
      commit,
    ]);
    const addresses = addedPrivateAddresses(diff, allow);
    const secrets = addedSecrets(diff, allow, (text) => ctx.redact(text));
    ctx.log(`${scanSummary(scan)}; ${addresses.length} private address(es), ${secrets.length} known secret(s)\n`);
    const rows = [
      ...scan.findings.map((f) => `${findingLine(f)} [${anyCommit(f.fingerprint)}]`),
      ...secrets.map((s) => `a secret VibeMachine knows in ${s.file} line ${s.line} [${s.fingerprint}]`),
      ...addresses.map((a) => `private address ${a.address} in ${a.file} line ${a.line} [${a.fingerprint}]`),
    ];
    if (!rows.length) return scanSummary(scan);
    for (const row of rows.slice(0, FINDINGS_LISTED)) ctx.log(`finding: ${row}\n`);
    if (rows.length > FINDINGS_LISTED) ctx.log(`… ${rows.length - FINDINGS_LISTED} more\n`);
    return {
      exit_code: 1,
      error:
        `the scan stopped the publish, nothing was pushed: ${rows.length} finding(s), e.g. ${rows[0]!.slice(0, 300)}. ` +
        "Fix the export, or add what is fine to the step's allow",
    };
  }

  private save(
    ctx: PipelineStepContext,
    p: Pick<Target, 'projectId' | 'repo' | 'branch' | 'tag'> & { base: string | null; commit: string | null },
    state: PublishState = 'asked',
  ): void {
    this.opts.repos.pipelineRuns.savePublish({
      run_id: ctx.run.id,
      step: ctx.step.name,
      project_id: p.projectId,
      repo_id: p.repo.id,
      remote: p.repo.remote,
      branch: p.branch,
      base: p.base,
      commit_sha: p.commit,
      tag: p.tag,
      state,
      at: new Date(this.now()).toISOString(),
    });
  }

  // ── push ───────────────────────────────────────────────────────────────────

  /** Pushes the approved commit, then its tag. Without the abort signal: a push that is cut off may have arrived. */
  private async push(
    ctx: PipelineStepContext,
    { repo, branch, tag, cache }: Target,
    base: string | null,
    commit: string,
    head: string | null,
  ): Promise<PipelineStepResult> {
    if (ctx.signal.aborted) return { exit_code: 1, error: 'stopped before the push' };
    const send = (ref: string) =>
      this.opts.access(repo, (args, env) =>
        // No force and no lease: the remote refuses the push when the branch moved on or the tag exists.
        this.exec([...args, '-C', cache, 'push', '--quiet', repo.remote, `${commit}:${ref}`], env),
      );
    const at = tag ? await this.remoteRef(repo, cache, `refs/tags/${tag}`) : null;
    if (at !== null && at !== commit) {
      const where = head === commit ? `${short(commit)} is on ${branch}, but` : 'nothing was pushed:';
      return { exit_code: 1, error: `${where} tag ${tag} was created meanwhile at ${short(at)}` };
    }
    if (head !== commit) {
      ctx.log(`approved: pushing ${short(commit)} to ${repo.name} ${branch}\n`);
      await send(`refs/heads/${branch}`);
    }
    if (tag && at === null) {
      ctx.log(`tag ${tag} at ${short(commit)}\n`);
      await send(`refs/tags/${tag}`);
    }
    this.opts.repos.pipelineRuns.setPublishState(ctx.run.id, ctx.step.name, 'pushed');
    const ref = `refs/vibem-publish/${ctx.run.id.toLowerCase()}/${ctx.step.name}`;
    await this.exec(['-C', cache, 'update-ref', '-d', ref]).catch(() => '');
    ctx.log(`published ${commit} to ${repo.name} ${branch}${tag ? ` as ${tag}` : ''}\n`);
    return {
      exit_code: 0,
      output:
        `sha=${commit}\nbranch=${branch}\nprevious=${base ?? ''}\ntag=${tag ?? ''}\n` +
        `changed=${commit === base ? 'false' : 'true'}\n`,
    };
  }
}

const held = (hold: PipelineHold): PipelineStepResult => ({ exit_code: 0, hold });

const heading = (ctx: PipelineStepContext) =>
  `Step **${ctx.step.name}** of pipeline **${ctx.run.pipeline_name}** (run ${ctx.run.id})`;

/** Exit code of the export script when the project's check failed. */
const CHECK_FAILED = 97;

/**
 * Runs in the checkout: the export command, the check, then the folder as a bundle of one commit. git reads no config of
 * the image, so no filter (LFS) or line-ending rule changes a file; `-f` takes files a `.gitignore` of the export names.
 */
const EXPORT_SCRIPT = `set -eu
vibem_root="$(pwd -P)"
vibem_run="$VIBEM_PUBLISH_RUN"; vibem_check="$VIBEM_PUBLISH_CHECK"; vibem_bundle="$vibem_root/$VIBEM_PUBLISH_BUNDLE"
if [ -n "$VIBEM_PUBLISH_DIR" ]; then VIBEM_EXPORT_DIR="$vibem_root/$VIBEM_PUBLISH_DIR"; else VIBEM_EXPORT_DIR="$(mktemp -d)"; fi
export VIBEM_EXPORT_DIR
unset VIBEM_PUBLISH_RUN VIBEM_PUBLISH_CHECK VIBEM_PUBLISH_BUNDLE VIBEM_PUBLISH_DIR
if [ -n "$vibem_run" ]; then
  mkdir -p "$VIBEM_EXPORT_DIR"
  sh -e -c "$vibem_run"
fi
[ -d "$VIBEM_EXPORT_DIR" ] || { echo "vibem: there is no folder $VIBEM_EXPORT_DIR" >&2; exit 1; }
cd "$VIBEM_EXPORT_DIR"
if [ -n "$vibem_check" ]; then
  sh -e -c "$vibem_check" || { echo "vibem: the check failed (exit code $?)" >&2; exit ${CHECK_FAILED}; }
fi
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
vibem_git="$(mktemp -d)"
git init --quiet "$vibem_git"
vibem_git="$vibem_git/.git"
git --git-dir="$vibem_git" --work-tree=. add -A -f -- . ':(exclude)vibem-publish-*.bundle'
vibem_tree="$(git --git-dir="$vibem_git" write-tree)"
vibem_commit="$(git --git-dir="$vibem_git" -c user.name=export -c user.email=export@localhost commit-tree -m export "$vibem_tree")"
git --git-dir="$vibem_git" update-ref refs/heads/export "$vibem_commit"
git --git-dir="$vibem_git" bundle create --quiet "$vibem_bundle" refs/heads/export
rm -rf "$vibem_git"
echo "vibem: exported $VIBEM_EXPORT_DIR"
`;
