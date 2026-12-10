/**
 * The `self` pipeline target (task VM-1345, SPEC §17.45.9): the self-update of a master installed with install.sh,
 * without SSH. The master has the host's Docker socket (it is also the first node) and install.sh records where the
 * install lives (`VIBEM_INSTALL_METHOD`, `VIBEM_INSTALL_DIR`), so the update runs in a helper container on that Docker
 * with the install directory mounted at its host path:
 *
 * - `backup`: the master's own backup (the backup service, no API token), output `backup=<path>`.
 * - `update`: output `previous=<running tag>` (and `previous_digest` when the running image is pinned), then starts
 *   the detached helper `vibem-self-update-<run>` that downloads the target release's install.sh and runs
 *   `install.sh --version $TAG` on the install (compose files, `.env`, pull, `compose up -d`, health check). With
 *   `DIGEST` (the digest the owner approved, VM-62/VM-1393) it runs `install.sh --digest $DIGEST`: install.sh refuses
 *   when the tag points at another image now (exit 3, nothing changed) and pins the master image to
 *   `<image>:<tag>@<digest>`. An unhealthy start rolls back in the helper: install.sh of the previous version with
 *   `--no-start` (pinned to the previous digest when it was), the backup restored (`vibem-master restore --force` in a
 *   one-off master container), the previous version started. The helper survives the master's restart; its exit code
 *   is the result (0 updated, 1 rolled back, 2 failed, 3 refused: the tag's digest is not the approved one).
 * - `wait` (mark it `resume_after_restart`): waits for that helper, logs its output and answers its exit code.
 * - `rollback`: the same rollback in a detached helper (`…-rollback`); returns at once (the master restarts).
 * Global pipelines only.
 *
 * A rollback restores the backup the run's own `backup` step took, so the restarted master finds the run rewound to
 * "backup running" (VM-1395). `reconcile` puts it back on track from what lives outside the database, the update
 * helper (its env: TAG, PREVIOUS, BACKUP): the backup and update steps succeeded with those outputs, the run resumes
 * at `wait`, which records the helper's result and removes it.
 *
 * The same happens when a later step (the health check) fails and the rollback step's helper restores the backup
 * (VM-1400): the run had ended `failed` with the rollback step done, but the restored record says "backup running".
 * Then `reconcile` finds the rollback helper (its env: PREVIOUS, BACKUP, FAILED_STEP, UPDATE) and ends the run as it
 * ended: the main steps before the failed one succeeded, the failed one failed, the rest skipped, the rollback step
 * succeeded; error `step <failed> failed: rolled back to <previous> with the backup restored`. After the recovery
 * (`recovered`) every rollback helper is waited for in the background and removed once it exited.
 */
import { DockerApiError, type DockerEngine } from '@vibem/node';
import type { PipelineCheck, PipelineRun, PipelineStep } from '@vibem/shared';
import type { PipelineDefinition } from '../executor.js';
import type {
  PipelineReconcile,
  PipelineReconcileEnd,
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';

export const DEFAULT_SELF_UPDATE_HELPER_IMAGE = 'docker:27-cli';
export const DEFAULT_INSTALL_RAW_URL = 'https://raw.githubusercontent.com/vibemachine-hq/vibemachine';
const HELPER_MEMORY = 256 * 1024 * 1024;
const POLL_MS = 2000;
/** How long `recovered` waits for a rollback helper to exit before leaving it be. */
const SWEEP_MAX_MS = 30 * 60_000;
const LOG_TAIL = 80;

/**
 * The helper (POSIX sh on the docker CLI image: busybox, docker, compose). Env: MODE update|rollback, TAG, DIGEST,
 * PREVIOUS, PREVIOUS_DIGEST, DIR, METHOD, RAW_URL, BACKUP. Exit 0 = done, 1 = the update failed and was rolled back,
 * 2 = failed, 3 = refused before anything changed (install.sh: the tag is not the approved DIGEST).
 */
export const SELF_UPDATE_HELPER_SCRIPT = String.raw`
set -u
say() { echo "self-update: $*"; }
cd "$DIR" || { say "no install in $DIR"; exit 2; }
env_of() { sed -n "s/^$1=//p" .env | head -n1; }
# install.sh as the install's own user, project, registry, run image and extra compose files.
SUDO_UID=$(env_of VIBEM_UID); SUDO_GID=$(env_of VIBEM_GID)
export SUDO_UID="\${SUDO_UID:-1000}" SUDO_GID="\${SUDO_GID:-1000}"
export VIBEM_INSTALL_PROJECT="$(env_of COMPOSE_PROJECT_NAME)" VIBEM_INSTALL_RAW_URL="$RAW_URL"
reg=$(env_of VIBEM_REGISTRY); [ -z "$reg" ] || export VIBEM_REGISTRY="$reg"
run=$(env_of VIBEM_RUN_IMAGE); [ -z "$run" ] || export VIBEM_RUN_IMAGE="$run"
files=$(env_of COMPOSE_FILE)
extra=$(printf '%s' "$files" | sed -e 's#^docker-compose.yml:docker-compose.release.yml:\{0,1\}##' -e 's#^src/docker-compose.yml:\{0,1\}##')
[ -z "$extra" ] || export VIBEM_INSTALL_EXTRA_COMPOSE="$extra"
src=""; [ "$METHOD" = install.sh-source ] && src=--from-source
tmp=$(mktemp -d)
installer() { # installer <tag> [args]: install.sh of that release
  tag=$1; shift
  if ! wget -qO "$tmp/install-$tag.sh" "$RAW_URL/$tag/install.sh"; then
    say "could not download install.sh of $tag from $RAW_URL"
    return 1
  fi
  sh "$tmp/install-$tag.sh" --dir "$DIR" --version "$tag" $src "$@"
}
# The rollback goes back to the previous reference: pinned to its digest when it was (no tag check: it ran before).
prev_pin() { [ -z "\${PREVIOUS_DIGEST:-}" ] || echo "--digest \${PREVIOUS_DIGEST}"; }
rollback() { # rollback <tag>: the previous version's files, the backup, then start it
  prev=$1
  [ -n "$prev" ] || { say "no previous version recorded"; return 1; }
  say "rolling back to $prev"
  VIBEM_INSTALL_VERIFY_DIGEST=0 installer "$prev" --no-start $(prev_pin) || return 1
  if [ -n "$BACKUP" ]; then
    say "restoring $BACKUP"
    docker compose stop master || true
    docker compose run --rm --no-deps -T master vibem-master restore "$BACKUP" --force || return 1
  else
    say "no backup recorded: only the version goes back"
  fi
  VIBEM_INSTALL_VERIFY_DIGEST=0 installer "$prev" $(prev_pin)
}
case "$MODE" in
  update)
    say "updating $DIR from \${PREVIOUS:-?} to $TAG\${DIGEST:+ pinned to $DIGEST}"
    # A moment for the pipeline to record the update step before the master restarts.
    sleep "\${SELF_UPDATE_APPLY_DELAY:-3}"
    pin=""; [ -z "\${DIGEST:-}" ] || pin="--digest $DIGEST"
    installer "$TAG" $pin; rc=$?
    if [ "$rc" = 0 ]; then say "healthy on $TAG"; exit 0; fi
    if [ "$rc" = 3 ]; then say "refused: $TAG is not the approved image $DIGEST; nothing changed"; exit 3; fi
    say "the update to $TAG failed"
    if [ "$PREVIOUS" = "$TAG" ]; then exit 2; fi
    if rollback "$PREVIOUS"; then say "rolled back to $PREVIOUS"; exit 1; fi
    say "the rollback failed: see the log above"
    exit 2
    ;;
  rollback)
    sleep "\${SELF_UPDATE_APPLY_DELAY:-3}"
    if rollback "$PREVIOUS"; then say "rolled back to $PREVIOUS"; exit 0; fi
    exit 2
    ;;
  *) say "unknown MODE $MODE"; exit 2 ;;
esac
`.replaceAll('\\$', '$');

export interface SelfInstall {
  /** `install.sh` or `install.sh-source`. */
  method: string;
  dir: string | null;
}

export interface SelfTargetOptions {
  /** The recorded install (`VIBEM_INSTALL_*`); null = not an install.sh install: every step fails with why. */
  install: SelfInstall | null;
  docker: Pick<DockerEngine, 'json' | 'imageExists' | 'imagePull' | 'logs'>;
  /** The master's own backup; answers its path. */
  backup?: ((log: (line: string) => void) => Promise<string>) | undefined;
  /** The running image's tag (`VIBEM_IMAGE`), the version a rollback goes back to. */
  currentTag: () => string | null;
  /** The running image's digest when it is pinned (`…:<tag>@sha256:<hex>`, VM-1393): a rollback keeps that pin. */
  currentDigest?: (() => string | null) | undefined;
  /** This master's container id (its host name in Docker), to find the host path of its Docker socket. */
  selfContainer?: string | undefined;
  helperImage?: string | undefined;
  rawUrl?: string | undefined;
  /** Extra helper env (tests: `SELF_UPDATE_APPLY_DELAY`). */
  helperEnv?: Record<string, string> | undefined;
  pollMs?: number;
}

/** `vibem-self-update-<run id>` (lower case: Docker names). */
export const helperName = (runId: string, rollback = false) =>
  `vibem-self-update-${runId.toLowerCase()}${rollback ? '-rollback' : ''}`;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

/** The helper's env (`KEY=value` list of its inspect). */
function helperEnv(c: Inspect): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of c.Config?.Env ?? []) {
    const i = kv.indexOf('=');
    if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

interface Inspect {
  State?: { Status?: string; Running?: boolean; ExitCode?: number };
  Config?: { Env?: string[] | null };
  Mounts?: { Source?: string; Destination?: string }[];
}

export class SelfTarget implements PipelineTargetRunner {
  constructor(private readonly opts: SelfTargetOptions) {}

  /** Why this master cannot run `self` steps (null: it can). */
  unavailable(): string | null {
    const i = this.opts.install;
    if (!i || !i.method.startsWith('install.sh')) {
      return 'this master was not installed with install.sh (VIBEM_INSTALL_METHOD): use an ssh step to its host';
    }
    if (!i.dir) return 'the install directory is not known (VIBEM_INSTALL_DIR)';
    return null;
  }

  validate(_step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const out: string[] = [];
    if (pipeline.project_id) out.push('only global pipelines update this master');
    const why = this.unavailable();
    if (why) out.push(why);
    return out;
  }

  async dryRun(step: PipelineStep, pipeline: PipelineTargetPipeline): Promise<PipelineCheck[]> {
    const problems = this.validate(step, pipeline);
    if (problems.length) return problems.map((detail) => ({ check: 'self', status: 'error', detail }));
    const action = step.target.self?.action ?? '?';
    const image = this.helperImage();
    const present = await this.opts.docker.imageExists(image).catch(() => false);
    return [
      {
        check: 'self',
        status: 'ok',
        detail:
          action === 'backup'
            ? 'backs up this master'
            : `${action} of the install in ${this.opts.install!.dir} through a helper container (${image}${present ? '' : ', pulled first'})`,
      },
    ];
  }

  private helperImage(): string {
    return this.opts.helperImage ?? DEFAULT_SELF_UPDATE_HELPER_IMAGE;
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const why = this.unavailable();
    if (why) throw new Error(why);
    const action = ctx.step.target.self?.action;
    switch (action) {
      case 'backup': {
        if (!this.opts.backup) throw new Error('this master keeps no backups (its database is in memory)');
        const path = await this.opts.backup((line) => ctx.log(`${line}\n`));
        ctx.log(`backup: ${path}\n`);
        return { exit_code: 0, output: `backup=${path}\n` };
      }
      case 'update': {
        const tag = ctx.env.TAG ?? '';
        if (!TAG_RE.test(tag)) throw new Error(`TAG is not an image tag: "${tag}"`);
        const digest = ctx.env.DIGEST?.trim() ?? '';
        if (digest && !DIGEST_RE.test(digest)) throw new Error(`DIGEST is not an image digest: "${digest}"`);
        const previous = this.opts.currentTag() ?? '';
        const previousDigest = this.currentDigest();
        await this.startHelper(ctx, 'update', { tag, digest, previous, previousDigest });
        ctx.log(
          `updating from ${previous || '?'} to ${tag}${digest ? ` pinned to ${digest}` : ''} in ${helperName(ctx.run.id)} (detached)\n`,
        );
        return {
          exit_code: 0,
          output: `previous=${previous}\n${previousDigest ? `previous_digest=${previousDigest}\n` : ''}`,
        };
      }
      case 'wait':
        return this.wait(ctx);
      case 'rollback': {
        const recorded = ctx.env.VIBEM_STEP_UPDATE_PREVIOUS;
        const previous = recorded ?? this.opts.currentTag() ?? '';
        // The update step's record, else (no update step ran) the running image's own pin.
        const pinned =
          recorded !== undefined ? (ctx.env.VIBEM_STEP_UPDATE_PREVIOUS_DIGEST ?? '') : this.currentDigest();
        const previousDigest = DIGEST_RE.test(pinned) ? pinned : '';
        await this.startHelper(
          ctx,
          'rollback',
          { tag: previous, digest: '', previous, previousDigest },
          {
            // What a reconcile needs when this helper's restore rewinds the run (VM-1400).
            UPDATE: ctx.env.TAG ?? '',
            FAILED_STEP: ctx.env.VIBEM_FAILED_STEP ?? '',
          },
        );
        ctx.log(`rolling back to ${previous || '?'} in ${helperName(ctx.run.id, true)} (detached)\n`);
        return { exit_code: 0 };
      }
      default:
        throw new Error(`unknown self action ${String(action)}`);
    }
  }

  private currentDigest(): string {
    const d = this.opts.currentDigest?.() ?? '';
    return DIGEST_RE.test(d) ? d : '';
  }

  /** The host path of the Docker socket this master uses (its own mount), else the default. */
  private async socketSource(): Promise<string> {
    if (this.opts.selfContainer) {
      try {
        const me = await this.opts.docker.json<Inspect>(
          'GET',
          `/containers/${encodeURIComponent(this.opts.selfContainer)}/json`,
        );
        const m = me.Mounts?.find((x) => x.Destination === '/var/run/docker.sock');
        if (m?.Source) return m.Source;
      } catch {
        // Not in a container (or not visible): the default path.
      }
    }
    return '/var/run/docker.sock';
  }

  private async startHelper(
    ctx: PipelineStepContext,
    mode: 'update' | 'rollback',
    ref: { tag: string; digest: string; previous: string; previousDigest: string },
    extra: Record<string, string> = {},
  ) {
    const name = helperName(ctx.run.id, mode === 'rollback');
    const existing = await this.inspect(name);
    if (existing) {
      // A retried step: the helper is already at work (or done); never start a second update.
      ctx.log(`${name} exists already (${existing.State?.Status ?? '?'}): not started again\n`);
      return;
    }
    const image = this.helperImage();
    if (!(await this.opts.docker.imageExists(image))) {
      ctx.log(`pulling ${image}\n`);
      await this.opts.docker.imagePull(image);
    }
    const dir = this.opts.install!.dir!;
    const env = {
      MODE: mode,
      TAG: ref.tag,
      DIGEST: ref.digest,
      PREVIOUS: ref.previous,
      PREVIOUS_DIGEST: ref.previousDigest,
      DIR: dir,
      METHOD: this.opts.install!.method,
      RAW_URL: this.opts.rawUrl ?? DEFAULT_INSTALL_RAW_URL,
      BACKUP: ctx.env.VIBEM_STEP_BACKUP_BACKUP ?? '',
      ...extra,
      ...this.opts.helperEnv,
    };
    const created = await this.opts.docker.json<{ Id: string }>(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      {
        Image: image,
        Entrypoint: ['sh', '-c', SELF_UPDATE_HELPER_SCRIPT],
        Cmd: [],
        User: '0:0',
        WorkingDir: dir,
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        Labels: {
          'vibem.managed': 'true',
          'vibem.kind': 'self-update',
          'vibem.created-by': 'system',
          'vibem.pipeline-run': ctx.run.id,
        },
        HostConfig: {
          Binds: [`${await this.socketSource()}:/var/run/docker.sock`, `${dir}:${dir}`],
          Memory: HELPER_MEMORY,
          MemorySwap: HELPER_MEMORY,
          PidsLimit: 256,
          RestartPolicy: { Name: 'no' },
        },
      },
    );
    await this.opts.docker.json('POST', `/containers/${created.Id}/start`);
  }

  private async inspect(name: string): Promise<Inspect | null> {
    try {
      return await this.opts.docker.json<Inspect>('GET', `/containers/${encodeURIComponent(name)}/json`);
    } catch (err) {
      if (err instanceof DockerApiError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * A lost run of a pipeline with a `wait` step whose update helper exists (VM-1395): the helper started, so the
   * backup and update steps ran; their outputs come from the helper's env. Only when every main step before `wait` is
   * a `self` backup or update step (else nothing is known of the others).
   */
  async reconcile(run: PipelineRun, pipeline: PipelineDefinition): Promise<PipelineReconcile | null> {
    if (this.unavailable()) return null;
    const at = pipeline.steps.findIndex((s) => s.target.self?.action === 'wait');
    if (at < 1) return null;
    const before = pipeline.steps.slice(0, at);
    if (!before.every((s) => s.target.self?.action === 'backup' || s.target.self?.action === 'update')) return null;
    if (!before.some((s) => s.target.self?.action === 'update')) return null;
    const c = await this.inspect(helperName(run.id)).catch(() => null);
    if (!c) return this.reconcileRollback(run, pipeline);
    const env = helperEnv(c);
    const outputs: Record<string, Record<string, string>> = {};
    for (const s of before) {
      outputs[s.name] =
        s.target.self?.action === 'backup'
          ? env.BACKUP
            ? { backup: env.BACKUP }
            : {}
          : { previous: env.PREVIOUS ?? '', ...(env.PREVIOUS_DIGEST ? { previous_digest: env.PREVIOUS_DIGEST } : {}) };
    }
    return {
      resume_at: pipeline.steps[at]!.name,
      outputs,
      note: `recorded from ${helperName(run.id)} after a restart (a restored backup had rewound this run)`,
    };
  }

  /**
   * A rewound run whose rollback step's helper exists (VM-1400): the run had failed at `FAILED_STEP` and rolled back.
   * Ends it as it ended (see the file comment); null when the helper or its record is missing.
   */
  private async reconcileRollback(
    run: PipelineRun,
    pipeline: PipelineDefinition,
  ): Promise<PipelineReconcileEnd | null> {
    const name = helperName(run.id, true);
    const c = await this.inspect(name).catch(() => null);
    if (!c) return null;
    const env = helperEnv(c);
    const failedAt = pipeline.steps.findIndex((s) => s.name === env.FAILED_STEP);
    const ownAt = pipeline.rollback_steps.findIndex((s) => s.target.self?.action === 'rollback');
    if (failedAt < 0 || ownAt < 0) return null;
    const note = `recorded from ${name} after a restart (a restored backup had rewound this run)`;
    const outputsOf = (s: PipelineStep): Record<string, string> => {
      switch (s.target.self?.action) {
        case 'backup':
          return env.BACKUP ? { backup: env.BACKUP } : {};
        case 'update':
          return {
            previous: env.PREVIOUS ?? '',
            ...(env.PREVIOUS_DIGEST ? { previous_digest: env.PREVIOUS_DIGEST } : {}),
          };
        case 'wait':
          return { result: 'updated' };
        default:
          return {};
      }
    };
    const exited = c.State?.Status === 'exited' || c.State?.Status === 'dead';
    const code = exited ? (c.State?.ExitCode ?? 2) : 0;
    const tail = exited ? await this.opts.docker.logs(name, { tail: LOG_TAIL }).catch(() => '') : '';
    const failed = pipeline.steps[failedAt]!.name;
    const to = env.PREVIOUS ? ` to ${env.PREVIOUS}` : '';
    const error =
      code === 0
        ? `step ${failed} failed: rolled back${to}${env.BACKUP ? ' with the backup restored' : ''}`
        : `step ${failed} failed and the rollback${to} failed: see the ${pipeline.rollback_steps[ownAt]!.name} step log`;
    const steps: PipelineReconcileEnd['end']['steps'] = [
      ...pipeline.steps.map((s, i) => ({
        phase: 'main' as const,
        name: s.name,
        step:
          i < failedAt
            ? { status: 'succeeded' as const, outputs: outputsOf(s), note }
            : i === failedAt
              ? {
                  status: 'failed' as const,
                  exit_code: null,
                  note: `failed (its result was lost with the restored backup; ${name} rolled back)`,
                }
              : { status: 'skipped' as const, note: null },
      })),
      ...pipeline.rollback_steps.slice(0, ownAt + 1).map((s, i) => ({
        phase: 'rollback' as const,
        name: s.name,
        step:
          i < ownAt
            ? { status: 'succeeded' as const, note }
            : {
                status: code === 0 ? ('succeeded' as const) : ('failed' as const),
                exit_code: code,
                note: code === 0 ? note : error,
                log:
                  `rolling back${to}${env.UPDATE ? ` from ${env.UPDATE}` : ''} in ${name} (detached)\n` +
                  (tail ? (tail.endsWith('\n') ? tail : `${tail}\n`) : ''),
              },
      })),
    ];
    return { end: { error, steps } };
  }

  /** After the restart recovery: waits for every rollback helper in the background and removes it (VM-1400). */
  recovered(): void {
    if (this.unavailable()) return;
    void this.sweep().catch(() => {});
  }

  private async sweep(): Promise<void> {
    const filters = encodeURIComponent(JSON.stringify({ label: ['vibem.kind=self-update'] }));
    const list = await this.opts.docker.json<{ Names?: string[] }[]>(
      'GET',
      `/containers/json?all=true&filters=${filters}`,
    );
    const names = list
      .flatMap((c) => c.Names ?? [])
      .map((n) => n.replace(/^\//, ''))
      .filter((n) => n.startsWith('vibem-self-update-') && n.endsWith('-rollback'));
    await Promise.all(
      names.map(async (name) => {
        const deadline = Date.now() + SWEEP_MAX_MS;
        for (;;) {
          const c = await this.inspect(name);
          if (!c) return;
          if (c.State?.Status === 'exited' || c.State?.Status === 'dead') break;
          if (Date.now() > deadline) return;
          await new Promise<void>((r) => setTimeout(r, this.opts.pollMs ?? POLL_MS).unref?.());
        }
        await this.opts.docker.json('DELETE', `/containers/${encodeURIComponent(name)}?force=true`);
      }),
    );
  }

  /** Waits for the update helper; its log goes into the step log, its exit code is the step's. */
  private async wait(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const name = helperName(ctx.run.id);
    for (;;) {
      const c = await this.inspect(name);
      if (!c) throw new Error(`no update helper ${name}: the update step did not start one`);
      if (c.State?.Status === 'exited' || c.State?.Status === 'dead') {
        const code = c.State.ExitCode ?? 2;
        const tail = await this.opts.docker.logs(name, { tail: LOG_TAIL }).catch(() => '');
        if (tail) ctx.log(tail.endsWith('\n') ? tail : `${tail}\n`);
        const { TAG: tag = '', DIGEST: digest = '', PREVIOUS: previous = '', BACKUP: backup = '' } = helperEnv(c);
        const to = tag ? ` to ${tag}` : '';
        const result =
          code === 0
            ? `updated${to}${digest ? ` (${digest})` : ''}`
            : code === 1
              ? `the update${to} failed and was rolled back${previous ? ` to ${previous}` : ''}` +
                (backup ? ' with the backup restored' : '')
              : code === 3
                ? `the update${to} was refused: the tag no longer points at the approved image ${digest}; nothing changed`
                : `the update${to} failed and could not be rolled back: see the step log`;
        ctx.log(`${result}\n`);
        await this.opts.docker.json('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch(() => {});
        return {
          exit_code: code,
          output: `result=${code === 0 ? 'updated' : code === 1 ? 'rolled_back' : code === 3 ? 'refused' : 'failed'}\n`,
          ...(code === 0 ? {} : { error: result }),
        };
      }
      if (ctx.signal.aborted) throw new Error(`stopped waiting for ${name} (${String(ctx.signal.reason ?? 'abort')})`);
      await sleep(this.opts.pollMs ?? POLL_MS, ctx.signal);
    }
  }
}
