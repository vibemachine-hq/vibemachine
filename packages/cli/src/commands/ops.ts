// Job, gc, activity and shell completion commands (task 197, API.md "Jobs", "Inbox, activity", "Global").
// Type-only imports from @vibem/shared: this module adds nothing to the CLI's startup time.
import type { ActivityEvent, BackupEstimate, BackupList, Job, JobLogLine, PruneRequest } from '@vibem/shared';
import { optionsOf, UsageError, type Command } from '../command.js';
import type { Context } from '../context.js';
import { outlast } from '../outlast.js';
import { clean, detail, line, oneLine } from '../output.js';
import { raw } from '../raw.js';
import { bytes } from './containers.js';

/**
 * First poll interval of `--wait` (the master publishes progress at most once a second); it grows ×1.5 up to
 * {@link WAIT_POLL_MAX_MS} (VM-1562: a long job polled every half second burnt a run's api_calls guard).
 */
export const WAIT_POLL_MS = 1000;
export const WAIT_POLL_MAX_MS = 5000;
/** The next poll interval after `ms` (VM-1562): ×1.5, at most {@link WAIT_POLL_MAX_MS}. */
export const nextPoll = (ms: number) => Math.min(Math.round(ms * 1.5), WAIT_POLL_MAX_MS);
const DEFAULT_WAIT_TIMEOUT_S = 600;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

const percent = (j: Job) => `${Math.round(j.progress.percent)}%`;
const jobLine = (j: Job) =>
  line(
    j.id,
    j.kind,
    j.status,
    percent(j),
    `attempt ${j.attempts}/${j.max_attempts}`,
    j.cancel_requested && !TERMINAL.has(j.status) && 'cancel requested',
    oneLine(j.status === 'failed' && j.error ? j.error : j.progress.message, 80),
  );
const nonEmpty = (o: Record<string, unknown> | null) => (o && Object.keys(o).length > 0 ? o : undefined);
const jobDetail = (j: Job) =>
  detail([
    ['job', `${j.kind} ${j.id}`],
    ['status', j.cancel_requested && !TERMINAL.has(j.status) ? `${j.status} (cancel requested)` : j.status],
    ['progress', line(percent(j), clean(j.progress.message))],
    ['scope', line(j.scope, j.project_id && `project ${j.project_id}`, j.node_id && `node ${j.node_id}`)],
    ['runs on', j.runs_on],
    ['attempts', `${j.attempts}/${j.max_attempts}`],
    ['next attempt', j.next_attempt_at],
    ['key', j.key],
    ['error', j.error],
    ['params', nonEmpty(j.params)],
    ['result', nonEmpty(j.result)],
    ['created', `${j.created_at} by ${j.created_by}`],
    ['started', j.started_at],
    ['ended', j.ended_at],
    ['version', j.version],
  ]);
const logLine = (l: JobLogLine) => line(l.at, `[${l.attempt}]`, oneLine(l.line, 500));
const activityLine = (e: ActivityEvent) => line(`#${e.seq}`, e.ts, e.type, e.actor, oneLine(e.summary, 120));

const projectFilter = {
  type: 'string',
  short: 'p',
  value: '<slug>',
  description: 'only this project (default $VIBEM_PROJECT)',
} as const;
const waitOptions = {
  wait: {
    type: 'boolean',
    short: 'w',
    description: 'follow the job, printing progress until it ends (exit 1 unless it succeeds)',
  },
  timeout: {
    type: 'string',
    value: '<s>',
    description: `give up waiting after s seconds (default ${DEFAULT_WAIT_TIMEOUT_S})`,
  },
} as const;

/**
 * Follows a job until it ends: polls `GET /jobs/:id` from every WAIT_POLL_MS up to every WAIT_POLL_MAX_MS (bounded by
 * `--timeout`), prints a progress
 * line whenever it changes (stderr with --json; none with `quiet`, for commands that print their own result) and
 * finally the job. Exit 0 when it succeeded, else 1.
 */
/** One object of a `docker.prune` job result. */
export interface PruneResultItem {
  kind: string;
  target: string;
  name: string;
  reason: string;
}

/**
 * Maps `vibem container prune --only` values to the plan's targets (VM-1179): a target or a name as the preview lists
 * it selects every item with it; otherwise a unique prefix of an id (`sha256:` optional). Ambiguous prefixes and
 * values the preview does not have are `unknown`.
 */
export function resolvePruneTargets(
  planned: readonly PruneResultItem[],
  wanted: readonly string[],
): { targets: string[]; unknown: string[] } {
  const targets = new Set<string>();
  const unknown: string[] = [];
  const bare = (id: string) => id.replace(/^sha256:/, '');
  for (const w of wanted) {
    const exact = planned.filter((i) => i.target === w || i.name === w);
    const hits = exact.length > 0 || !bare(w) ? exact : planned.filter((i) => bare(i.target).startsWith(bare(w)));
    // A prefix must name one object; an exact name may name several (e.g. a container and its volume).
    if (hits.length === 0 || (exact.length === 0 && hits.length > 1)) unknown.push(w);
    else for (const h of hits) targets.add(h.target);
  }
  return { targets: [...targets], unknown };
}

export async function follow(ctx: Context, start: Job, opts: FollowOptions = {}): Promise<number> {
  return (await followJob(ctx, start, opts)).code;
}

interface FollowOptions {
  quiet?: boolean;
  timeoutS?: number;
  /** End of a wait that began before this (ms of the IO's clock); default `timeoutS` from now. */
  deadline?: number;
  noPrint?: boolean;
}

/**
 * {@link follow} with the job as last seen: a job that succeeded may still name failed items in its result, and the
 * command's exit code has to say so, with --json too (VM-2237).
 */
export async function followJob(
  ctx: Context,
  start: Job,
  opts: FollowOptions = {},
): Promise<{ code: number; job: Job }> {
  const sleep = ctx.io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.io.now ?? Date.now;
  const timeoutS = ctx.int('timeout', { min: 1 }) ?? opts.timeoutS ?? DEFAULT_WAIT_TIMEOUT_S;
  const deadline = opts.deadline ?? now() + timeoutS * 1000;
  const patient = outlast(ctx.io, deadline);
  const maxPolls = Math.ceil((timeoutS * 1000) / WAIT_POLL_MS);
  const progress = (line: string) => (ctx.json ? ctx.err(line) : ctx.out(line));
  let job = start;
  let last = '';
  let interval = WAIT_POLL_MS;
  for (let poll = 0; ; poll++) {
    const current = jobLine(job);
    if (current !== last && !opts.quiet) progress(current);
    last = current;
    if (TERMINAL.has(job.status)) break;
    if (poll >= maxPolls || now() >= deadline) {
      ctx.err(`vibem: job ${job.id} is still ${job.status} after ${timeoutS}s (vibem job show ${job.id})`);
      if (ctx.json) ctx.print(job, () => []);
      return { code: 1, job };
    }
    await sleep(interval);
    interval = nextPoll(interval);
    job = await patient(() => ctx.call('getJob', { params: { id: start.id } }));
  }
  if (ctx.json && !opts.noPrint) ctx.print(job, () => []);
  if (job.status === 'failed') ctx.err(`vibem: job ${job.kind} ${job.id} failed: ${oneLine(job.error ?? '', 500)}`);
  if (job.status === 'cancelled') ctx.err(`vibem: job ${job.kind} ${job.id} was cancelled`);
  return { code: job.status === 'succeeded' ? 0 : 1, job };
}

function backupLines(list: BackupList): string[] {
  if (!list.dir) return ['this master has no data dir to back up (in-memory database)'];
  const every = list.interval_hours === null ? 'no scheduled backups' : `every ${list.interval_hours} h`;
  return [
    `${list.dir} (${every}, newest ${list.keep} kept)`,
    ...list.items.map((b) =>
      line(
        b.name,
        b.created_at,
        bytes(b.bytes),
        b.trigger,
        `${b.migrations} migrations`,
        b.parts.join(','),
        b.repos && `repos ${b.repos.join(',')}`,
        b.sensitive && 'sensitive: holds the vault key',
        b.vault_key === 'external' && 'key not included',
      ),
    ),
    ...(list.items.length === 0 ? ['no backups yet (vibem backup)'] : []),
  ];
}

/** Backup parts (VM-1530) with the CLI's short aliases. */
const BACKUP_PARTS = [
  'database',
  'vault_key',
  'tls',
  'git',
  'artifacts',
  'transcripts',
  'registry',
  'node',
  'project_files',
] as const;
type BackupPart = (typeof BACKUP_PARTS)[number];
const PART_ALIASES: Record<string, BackupPart> = { db: 'database', key: 'vault_key', repos: 'git' };

export function backupParts(list: string, command: Command): BackupPart[] {
  const out: BackupPart[] = [];
  for (const raw of list.split(',')) {
    const name = raw.trim().replace(/-/g, '_');
    if (!name) continue;
    const part = PART_ALIASES[name] ?? (BACKUP_PARTS as readonly string[]).find((p) => p === name);
    if (!part)
      throw new UsageError(
        `unknown backup part ${raw.trim()}: one of ${BACKUP_PARTS.join(', ')} (aliases db, key, repos)`,
        command,
      );
    if (!out.includes(part as BackupPart)) out.push(part as BackupPart);
  }
  return out;
}

function estimateLines(e: BackupEstimate): string[] {
  return [
    ...e.parts.map((p) =>
      line(
        p.part,
        p.available ? bytes(p.bytes) : 'nothing here',
        p.available && `${p.files} files`,
        p.scheduled && 'scheduled',
      ),
    ),
    ...(e.repos.length > 0
      ? ['', 'built-in git repos:', ...e.repos.map((r) => line(`  ${r.name}`, bytes(r.bytes)))]
      : []),
  ];
}

function jobId(ctx: Context): string {
  return ctx.arg('id') as string;
}

/** The generated completion script for `shell` from the command registry. */
export function completionScript(shell: string, commands: readonly Command[]): string {
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const entries = commands.map((c) => {
    const opts = Object.entries(optionsOf(c))
      .filter(([, o]) => !o.hidden)
      .flatMap(([name, o]) => [`--${name}`, ...(o.short ? [`-${o.short}`] : [])]);
    return quote(`${c.path.join(' ')}|${opts.join(' ')}`);
  });
  // Shared logic: the typed words (after `vibem`) either complete a command path (→ its options when the word starts
  // with `-`, else the next path word of longer commands, else files) or are a prefix of paths (→ their next word).
  if (shell === 'bash') {
    return [
      '# bash completion for vibem (generated by `vibem completion bash`); add to ~/.bashrc:',
      '#   source <(vibem completion bash)',
      '_vibem() {',
      '  local cur="${COMP_WORDS[COMP_CWORD]}" typed="${COMP_WORDS[*]:1:COMP_CWORD-1}"',
      '  local entry cpath opts rest best="" bestopts="" next=""',
      '  local cmds=(',
      ...entries.map((e) => `    ${e}`),
      '  )',
      '  for entry in "${cmds[@]}"; do',
      '    cpath="${entry%%|*}" opts="${entry#*|}"',
      '    if [[ -n "$typed" && "$typed " == "$cpath "* ]]; then',
      '      if (( ${#cpath} > ${#best} )); then best="$cpath" bestopts="$opts"; fi',
      '    elif [[ -z "$typed" ]]; then next+=" ${cpath%% *}"',
      '    elif [[ "$cpath" == "$typed "* ]]; then rest="${cpath#"$typed "}"; next+=" ${rest%% *}"',
      '    fi',
      '  done',
      '  if [[ -n "$best" && "$cur" == -* ]]; then',
      '    mapfile -t COMPREPLY < <(compgen -W "$bestopts" -- "$cur")',
      '  elif [[ -n "$next" ]]; then',
      '    mapfile -t COMPREPLY < <(compgen -W "$(tr " " "\\n" <<<"$next" | sort -u)" -- "$cur")',
      '  else',
      '    COMPREPLY=()',
      '  fi',
      '}',
      'complete -o default -F _vibem vibem',
      '',
    ].join('\n');
  }
  if (shell === 'zsh') {
    return [
      '#compdef vibem',
      '# zsh completion for vibem (generated by `vibem completion zsh`); add to ~/.zshrc after compinit:',
      '#   source <(vibem completion zsh)',
      '_vibem() {',
      '  local cur="${words[CURRENT]}" typed="${(j: :)words[2,CURRENT-1]}"',
      '  local entry cpath opts rest best="" bestopts=""',
      '  local -a next',
      '  local -a cmds=(',
      ...entries.map((e) => `    ${e}`),
      '  )',
      '  for entry in "${cmds[@]}"; do',
      '    cpath="${entry%%|*}" opts="${entry#*|}"',
      '    if [[ -n "$typed" && "$typed " == "$cpath "* ]]; then',
      '      if (( ${#cpath} > ${#best} )); then best="$cpath" bestopts="$opts"; fi',
      '    elif [[ -z "$typed" ]]; then next+=("${cpath%% *}")',
      '    elif [[ "$cpath" == "$typed "* ]]; then rest="${cpath#"$typed "}"; next+=("${rest%% *}")',
      '    fi',
      '  done',
      '  if [[ -n "$best" && "$cur" == -* ]]; then',
      '    compadd -- ${=bestopts}',
      '  elif (( ${#next} )); then',
      '    compadd -- ${(u)next}',
      '  else',
      '    _files',
      '  fi',
      '}',
      'compdef _vibem vibem',
      '',
    ].join('\n');
  }
  throw new Error(`unsupported shell ${shell}`);
}

export const opsCommands: Command[] = [
  {
    path: ['preview', 'host'],
    summary: 'where per-run preview origins live (<run>-<port>.<suffix>); --check-dns resolves a random name',
    options: { 'check-dns': { type: 'boolean', description: 'check that the wildcard name points at the master' } },
    async run(ctx) {
      if (ctx.flag('check-dns')) {
        const res = await ctx.call('checkPreviewDns', {});
        ctx.print(res, () => [`${res.ok ? 'ok' : 'FAILED'}: ${res.message}`]);
        return res.ok ? undefined : 1;
      }
      const res = await ctx.call('getPreviewSettings', {});
      ctx.print(res, () => [
        res.suffix
          ? `preview origins: <run>-<port>.${res.suffix} (${res.source})`
          : `preview origins: off — sandboxed /api/v1/preview/ paths only (${res.source})`,
        'set your own wildcard domain: vibem config set --global preview.host <domain> (docs/PREVIEW-DNS.md)',
      ]);
    },
  },
  {
    path: ['job', 'ls'],
    summary: 'list jobs, newest first',
    list: true,
    options: {
      status: {
        type: 'string',
        multiple: true,
        value: '<status,…>',
        description: 'queued|running|succeeded|failed|cancelled (repeatable or a,b)',
      },
      kind: { type: 'string', multiple: true, value: '<kind,…>', description: 'job kind, e.g. gc, image_build (a,b)' },
      project: projectFilter,
    },
    async run(ctx) {
      const project = ctx.str('project') ?? ctx.settings.project;
      await ctx.list((query) => ctx.call('listJobs', { query: query as never }), jobLine, {
        ...ctx.anyOf('status', 'kind'),
        ...(project ? { project } : {}),
      });
    },
  },
  {
    path: ['job', 'show'],
    summary: 'show a job with its progress, result or error',
    args: [{ name: 'id', required: true }],
    async run(ctx) {
      const job = await ctx.call('getJob', { params: { id: jobId(ctx) } });
      ctx.print(job, () => jobDetail(job));
    },
  },
  {
    path: ['job', 'logs'],
    summary: 'log lines of a job, oldest first',
    args: [{ name: 'id', required: true }],
    list: true,
    async run(ctx) {
      const id = jobId(ctx);
      await ctx.list((query) => ctx.call('listJobLogs', { params: { id }, query: query as never }), logLine);
    },
  },
  {
    path: ['job', 'cancel'],
    summary: 'cancel a queued job, or ask a running one to stop',
    args: [{ name: 'id', required: true }],
    write: true,
    async run(ctx) {
      const job = await ctx.call('cancelJob', { params: { id: jobId(ctx) } });
      ctx.print(job, () => [jobLine(job)]);
    },
  },
  {
    path: ['job', 'retry'],
    summary: 'queue a failed or cancelled job again',
    args: [{ name: 'id', required: true }],
    write: true,
    options: waitOptions,
    async run(ctx) {
      const timeout = ctx.int('timeout', { min: 1 });
      if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
      const accepted = await ctx.call('retryJob', { params: { id: jobId(ctx) } });
      if (ctx.flag('wait')) return follow(ctx, accepted.job);
      ctx.print(accepted, () => [jobLine(accepted.job)]);
    },
  },
  {
    path: ['container', 'prune'],
    summary:
      'remove unused managed containers/images (and --volumes) of a node or project as a job; preview unless --apply',
    options: {
      node: { type: 'string', value: '<node>', description: 'the node (required without --project)' },
      project: { type: 'string', value: '<slug>', description: 'only objects of this project' },
      volumes: { type: 'boolean', description: 'also throwaway volumes (test stacks, MCP installs, jobs, browsers)' },
      'no-images': { type: 'boolean', description: 'keep images' },
      'no-containers': { type: 'boolean', description: 'keep containers' },
      'older-than': { type: 'string', value: '<days>', description: 'only objects created more than <days> days ago' },
      only: {
        type: 'string',
        value: '<target,...>',
        multiple: true,
        description: 'only these objects of the preview (names as listed, ids or id prefixes, volume names)',
      },
      apply: { type: 'boolean', description: 'remove (default: only list)' },
      timeout: waitOptions.timeout!,
    },
    async run(ctx) {
      const node = ctx.str('node');
      const project = ctx.str('project');
      if (!node && !project) throw new UsageError('pass --node or --project', ctx.command);
      const olderThan = ctx.int('older-than', { min: 1, max: 3650 });
      const wanted = ctx
        .strs('only')
        .flatMap((v) => v.split(','))
        .map((v) => v.trim())
        .filter(Boolean);
      if (ctx.strs('only').length > 0 && wanted.length === 0)
        throw new UsageError('--only needs a target', ctx.command);
      const body: PruneRequest = {
        containers: !ctx.flag('no-containers'),
        images: !ctx.flag('no-images'),
        volumes: ctx.flag('volumes'),
        dry_run: !ctx.flag('apply'),
        ...(olderThan !== undefined ? { older_than_days: olderThan } : {}),
        ...(project && node ? { node } : {}),
      };
      const prune = async (b: PruneRequest) => {
        const accepted = project
          ? await ctx.call('pruneProject', { params: { id: project }, body: b })
          : await ctx.call('pruneNode', { params: { id: node! }, body: b });
        return accepted.job;
      };
      if (wanted.length > 0) {
        // `only` takes the plan's targets (full ids, volume names); a preview with the same options maps what the
        // owner saw (names, short ids) to them, and an unknown value fails before anything is removed.
        const preview = await prune({ ...body, dry_run: true });
        const code = await follow(ctx, preview, { quiet: true, noPrint: true });
        if (code !== 0) return code;
        const done = await ctx.call('getJob', { params: { id: preview.id } });
        const planned = ((done.result ?? {}) as { would_remove?: PruneResultItem[] }).would_remove ?? [];
        const { targets, unknown } = resolvePruneTargets(planned, wanted);
        if (unknown.length > 0) {
          ctx.err(`vibem: not in the prune preview: ${unknown.join(', ')}`);
          for (const i of planned) ctx.err(`  ${i.kind}  ${i.name}  ${i.target}`);
          return 1;
        }
        body.only = targets;
      }
      const job = await prune(body);
      // The result lines below say everything; no job progress lines (task 262).
      const { code, job: finished } = await followJob(ctx, job, { quiet: true });
      if (code !== 0) return code;
      const r = (finished.result ?? {}) as {
        dry_run?: boolean;
        would_remove?: PruneResultItem[];
        removed?: PruneResultItem[];
        failed?: { kind: string; name: string; error: string }[];
      };
      const failed = r.failed ?? [];
      if (ctx.json) return failed.length > 0 ? 1 : 0;
      const items = r.dry_run ? (r.would_remove ?? []) : (r.removed ?? []);
      for (const i of items) ctx.out(`${r.dry_run ? 'would remove' : 'removed'}  ${i.kind}  ${i.name}  ${i.reason}`);
      for (const f of failed) ctx.out(`failed  ${f.kind}  ${f.name}  ${oneLine(f.error, 200)}`);
      if (items.length === 0) ctx.out('nothing to remove');
      else if (r.dry_run) ctx.out('dry run: repeat with --apply to remove');
      return failed.length > 0 ? 1 : 0;
    },
  },
  {
    path: ['gc'],
    summary: 'garbage collection as a job (expired idempotency keys, old history)',
    options: {
      ...waitOptions,
      key: { type: 'string', value: '<key>', description: 'dedupe key: the same key returns the same job' },
    },
    async run(ctx) {
      const timeout = ctx.int('timeout', { min: 1 });
      if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
      const key = ctx.str('key');
      const accepted = await ctx.call('runGc', { body: key ? { key } : {} });
      if (ctx.flag('wait')) return follow(ctx, accepted.job);
      ctx.print(accepted, () => [jobLine(accepted.job)]);
    },
  },
  {
    path: ['backup'],
    summary:
      'back up the master now as a job (database, vault key, internal TLS, built-in git repos, artifacts, ' +
      'transcripts, registry, node, project_files; --only/--skip pick parts, default the scheduled selection); restore with ' +
      '`vibem-master restore <dir>` on the stopped master',
    options: {
      ...waitOptions,
      key: { type: 'string', value: '<key>', description: 'dedupe key: the same key returns the same job' },
      only: {
        type: 'string',
        value: '<parts>',
        description: `only these parts, comma-separated: ${BACKUP_PARTS.join(', ')} (db, key, repos)`,
      },
      skip: { type: 'string', value: '<parts>', description: 'every part but these (of the scheduled selection)' },
      repo: {
        type: 'string',
        multiple: true,
        value: '<name>',
        description: 'only this built-in git repo (repeatable; needs the git part)',
      },
    },
    async run(ctx) {
      const timeout = ctx.int('timeout', { min: 1 });
      if (timeout !== undefined && !ctx.flag('wait')) throw new UsageError('--timeout needs --wait', ctx.command);
      const key = ctx.str('key');
      const only = ctx.str('only');
      const skip = ctx.str('skip');
      if (only !== undefined && skip !== undefined)
        throw new UsageError('give --only or --skip, not both', ctx.command);
      let parts: BackupPart[] | undefined;
      if (only !== undefined) parts = backupParts(only, ctx.command);
      if (skip !== undefined) {
        const skipped = backupParts(skip, ctx.command);
        const estimate = await ctx.call('getBackupEstimate', {});
        parts = estimate.parts.filter((p) => p.scheduled && !skipped.includes(p.part)).map((p) => p.part);
      }
      if (parts && parts.length === 0) throw new UsageError('no part left to back up', ctx.command);
      const repos = ctx.strs('repo');
      const accepted = await ctx.call('runBackup', {
        body: { ...(key ? { key } : {}), ...(parts ? { parts } : {}), ...(repos.length > 0 ? { repos } : {}) },
      });
      if (!ctx.flag('wait')) return ctx.print(accepted, () => [jobLine(accepted.job)]);
      const code = await follow(ctx, accepted.job);
      if (ctx.json || code !== 0) return code;
      const job = await ctx.call('getJob', { params: { id: accepted.job.id } });
      const r = (job.result ?? {}) as {
        path?: string;
        bytes?: number;
        vault_key?: string;
        parts?: string[];
        sensitive?: boolean;
      };
      if (r.path) ctx.out(`backup ${r.path} (${bytes(r.bytes ?? 0)}): ${(r.parts ?? []).join(', ')}`);
      if (r.sensitive) ctx.out('it holds the vault key: whoever has it can read every secret in it');
      if (r.vault_key === 'external')
        ctx.out('the vault key comes from VIBEM_MASTER_KEY(_FILE) and is not in the backup: keep it safe');
      return 0;
    },
  },
  {
    path: ['backup', 'ls'],
    summary: 'backups in the backup directory, newest first, and the backup settings',
    async run(ctx) {
      const list = await ctx.call('getBackups', {});
      ctx.print(list, () => backupLines(list));
    },
  },
  {
    path: ['backup', 'estimate'],
    summary: 'what each backup part would take now, and the built-in git repos with their size',
    async run(ctx) {
      const estimate = await ctx.call('getBackupEstimate', {});
      ctx.print(estimate, () => estimateLines(estimate));
    },
  },
  {
    path: ['backup', 'rm'],
    summary: 'delete a backup from the backup directory (owner)',
    args: [{ name: 'name', required: true }],
    async run(ctx) {
      const name = ctx.arg('name') as string;
      const r = await ctx.call('deleteBackup', { params: { name } });
      ctx.print(r, () => [`deleted ${name}`]);
    },
  },
  {
    path: ['backup', 'download'],
    summary: 'download a backup as a tar archive (owner; to ./<name>.tar or -o <file>)',
    args: [{ name: 'name', required: true }],
    options: {
      output: { type: 'string', short: 'o', value: '<file>', description: 'target file' },
      force: { type: 'boolean', description: 'overwrite an existing file' },
    },
    async run(ctx) {
      const name = ctx.arg('name') as string;
      if (!/^vibem-backup-\d{8}T\d{6}(\d{3})?Z$/.test(name))
        throw new UsageError(`${name} is not a backup name (vibem backup ls)`, ctx.command);
      if (!ctx.io.writeStream) throw new UsageError('this CLI build cannot write files', ctx.command);
      const target = ctx.str('output') ?? `${name}.tar`;
      const res = await raw(ctx, 'GET', `/backups/${encodeURIComponent(name)}/download`);
      if (!res.body) throw new UsageError('the master sent no archive', ctx.command);
      let written: number;
      try {
        // 0600: a backup may hold the vault key.
        written = await ctx.io.writeStream(target, res.body, { overwrite: ctx.flag('force'), mode: 0o600 });
      } catch (err) {
        if (/EEXIST/.test((err as Error).message))
          throw new UsageError(`${target} exists: pass --force or -o <file>`, ctx.command);
        throw err;
      }
      ctx.print({ name, file: target, bytes: written }, () => [`saved ${target} (${bytes(written)})`]);
    },
  },
  {
    path: ['activity'],
    summary: 'activity and audit log, newest first',
    list: true,
    options: {
      project: projectFilter,
      type: {
        type: 'string',
        short: 't',
        value: '<a,b>',
        description: 'types or prefixes, comma separated (task = task.*)',
      },
      since: { type: 'string', value: '<iso>', description: 'only entries at or after this time' },
      node: { type: 'string', value: '<id>', description: 'only entries of this node (its id)' },
    },
    async run(ctx) {
      if (ctx.strs('filter').length > 0) {
        throw new UsageError('activity takes --project, --type, --node and --since instead of --filter', ctx.command);
      }
      const project = ctx.str('project') ?? ctx.settings.project;
      await ctx.list((query) => ctx.call('listActivity', { query: query as never }), activityLine, {
        ...(project ? { project } : {}),
        ...(ctx.str('type') ? { type: ctx.str('type') } : {}),
        ...(ctx.str('since') ? { since: ctx.str('since') } : {}),
        ...(ctx.str('node') ? { node: ctx.str('node') } : {}),
      });
    },
  },
  {
    path: ['completion'],
    summary: 'print a shell completion script (bash or zsh) generated from the command list',
    args: [{ name: 'shell', required: true }],
    async run(ctx) {
      const shell = ctx.arg('shell') as string;
      if (shell !== 'bash' && shell !== 'zsh')
        throw new UsageError(`unsupported shell ${shell} (bash or zsh)`, ctx.command);
      // Read lazily: the registry imports this module, so a static import would be a cycle. The lazy registry, not
      // index.ts: importing index.ts here would put every command module in a shared chunk of the bundle (VM-1127).
      const { loadAllCommands } = await import('./registry.js');
      ctx.out(completionScript(shell, await loadAllCommands()));
    },
  },
];
